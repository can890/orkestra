package app.orkestra.mobile.wearsync;

import android.util.Log;
import app.orkestra.mobile.agentnotify.HostConfig;
import app.orkestra.mobile.agentnotify.MiniWebSocket;
import app.orkestra.mobile.agentnotify.RemoteCrypto;
import app.orkestra.mobile.heysovra.HeySovraHostRpc;
import app.orkestra.mobile.heysovra.HeySovraPrefs;
import com.google.android.gms.tasks.Tasks;
import com.google.android.gms.wearable.MessageEvent;
import com.google.android.gms.wearable.Wearable;
import com.google.android.gms.wearable.WearableListenerService;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/**
 * Saatin Bluetooth üzerinden gönderdiği:
 * - Eşleşme istemi (`/sovra/watch/request-hosts`)
 * - Wi-Fi kapalıyken RPC röle çağrısı (`/sovra/watch/voice-rpc`)
 * mesajlarını telefon üzerinde arka planda karşılayıp bilgisayara iletir.
 */
public final class SovraWearPhoneListenerService extends WearableListenerService {
    private static final String TAG = "SovraWearPhoneSvc";
    private static final String WATCH_CHANNEL = "heySovraWatch";
    private static final String LEGACY_CHANNEL = "heySovra";

    @Override
    public void onMessageReceived(MessageEvent event) {
        if (event == null) return;
        String path = event.getPath();
        if (SovraWearCompanion.PATH_REQUEST_HOSTS.equals(path)) {
            SovraWearCompanion.pushHostsToWatchBlocking(this);
            return;
        }
        if (SovraWearCompanion.PATH_VOICE_RPC.equals(path)) {
            handleRelayedVoiceRpc(event.getSourceNodeId(), event.getData());
        }
    }

    private void handleRelayedVoiceRpc(String sourceNodeId, byte[] rawBytes) {
        if (sourceNodeId == null || rawBytes == null || rawBytes.length == 0) return;
        String reqId = "";
        try {
            JSONObject req = new JSONObject(new String(rawBytes, StandardCharsets.UTF_8));
            reqId = req.optString("reqId", "");
            String rpcPath = req.optString("path", "");
            JSONObject input = req.optJSONObject("input");
            if (reqId.isEmpty() || rpcPath.isEmpty()) return;

            List<HostConfig> hosts = HeySovraPrefs.resolveHosts(this);
            if (hosts.isEmpty()) {
                sendRelayReply(sourceNodeId, reqId, false, null, "Telefonda eşleşmiş bilgisayar yok");
                return;
            }

            JSONObject result = executeOneShotWatchRpc(hosts, rpcPath, input != null ? input : new JSONObject());
            sendRelayReply(sourceNodeId, reqId, true, SovraWearCompanion.trimForBleBudget(result), "");
        } catch (Exception error) {
            Log.w(TAG, "Watch relay RPC failed: " + error.getMessage());
            if (!reqId.isEmpty()) {
                sendRelayReply(
                        sourceNodeId,
                        reqId,
                        false,
                        null,
                        error.getMessage() != null ? error.getMessage() : "Bilgisayara ulaşılamadı");
            }
        }
    }

    private JSONObject executeOneShotWatchRpc(List<HostConfig> hosts, String rpcPath, JSONObject input)
            throws Exception {
        // Saatin sesli komutu her zaman önce Mac'e gider; Huawei vb. yalnızca Mac'e hiç bağlanılamazsa denenir.
        Exception lastErr = null;
        for (HostConfig host : HeySovraHostRpc.orderMacFirst(hosts)) {
            boolean reachedHost = false;
            for (String address : host.addresses) {
                for (String channel : new String[]{WATCH_CHANNEL, LEGACY_CHANNEL}) {
                    MiniWebSocket ws = null;
                    try {
                        boolean tunnel = address.startsWith("wss://");
                        try {
                            ws = MiniWebSocket.connect(
                                    HostConfig.urlFor(address, host.port),
                                    tunnel ? 10_000 : 2_200);
                        } catch (Exception connectErr) {
                            lastErr = connectErr;
                            break; // Bu adrese bağlanılamadı: sonraki adrese geç.
                        }
                        reachedHost = true;
                        return handshakeAndCall(host, ws, channel, rpcPath, input);
                    } catch (UnsupportedWatchChannelException unsupported) {
                        // Eski sunucu: bir sonraki kanalı dene
                    } catch (Exception err) {
                        lastErr = err;
                    } finally {
                        if (ws != null) ws.close(1000);
                    }
                }
            }
            // Komut bu bilgisayara ulaştıysa başka bilgisayarda tekrar çalıştırma (çift komut olmasın).
            if (reachedHost && lastErr != null) throw lastErr;
        }
        throw lastErr != null ? lastErr : new IOException("Bilgisayar çevrimdışı");
    }

    private static final class UnsupportedWatchChannelException extends Exception {}

    private JSONObject handshakeAndCall(
            HostConfig host, MiniWebSocket ws, String channel, String rpcPath, JSONObject input)
            throws Exception {
        byte[] clientNonce = RemoteCrypto.randomBytes(RemoteCrypto.NONCE_BYTES);
        JSONObject hello = new JSONObject()
                .put("t", "hello")
                .put("v", 1)
                .put("deviceId", host.deviceId)
                .put("clientNonce", RemoteCrypto.base64UrlEncode(clientNonce));
        ws.sendText(hello.toString());

        MiniWebSocket.Message chMsg = ws.read();
        if (!chMsg.text) throw new IOException("expected challenge");
        JSONObject challenge = new JSONObject(chMsg.asText());
        byte[] serverNonce = RemoteCrypto.base64UrlDecode(challenge.optString("serverNonce", ""));
        if (serverNonce == null || serverNonce.length != RemoteCrypto.NONCE_BYTES) {
            throw new IOException("bad server nonce");
        }

        RemoteCrypto.ClientKeys keys = RemoteCrypto.deriveClientKeys(host.secret, clientNonce, serverNonce);
        RemoteCrypto.Sealer sealer = new RemoteCrypto.Sealer(keys.send, RemoteCrypto.DIRECTION_C2S);
        RemoteCrypto.Opener opener = new RemoteCrypto.Opener(keys.receive, RemoteCrypto.DIRECTION_S2C);

        JSONObject auth = new JSONObject()
                .put("t", "auth")
                .put("v", 1)
                .put("deviceId", host.deviceId)
                .put("clientName", "Galaxy Watch (Telefon Köprüsü)")
                .put("platform", "wearos")
                .put("channel", channel);
        ws.sendBinary(sealer.seal(auth.toString().getBytes(StandardCharsets.UTF_8)));

        MiniWebSocket.Message welcomeMsg = ws.read();
        if (welcomeMsg.text) throw new UnsupportedWatchChannelException();
        JSONObject welcome = new JSONObject(new String(opener.open(welcomeMsg.data), StandardCharsets.UTF_8));
        if (!channel.equals(welcome.optString("channel", ""))) {
            throw new UnsupportedWatchChannelException();
        }

        ws.setReadTimeout(36_000);
        String callId = "wr1";
        JSONObject wire = new JSONObject()
                .put("kind", "call")
                .put("id", callId)
                .put("path", rpcPath)
                .put("input", input);
        ws.sendBinary(sealer.seal(new JSONObject().put("t", "wire").put("m", wire).toString().getBytes(StandardCharsets.UTF_8)));

        while (true) {
            MiniWebSocket.Message frame = ws.read();
            if (frame.text) throw new IOException("unexpected text");
            JSONObject env = new JSONObject(new String(opener.open(frame.data), StandardCharsets.UTF_8));
            if ("ping".equals(env.optString("t"))) {
                ws.sendBinary(sealer.seal(new JSONObject().put("t", "pong").toString().getBytes(StandardCharsets.UTF_8)));
                continue;
            }
            if ("wire".equals(env.optString("t"))) {
                JSONObject m = env.optJSONObject("m");
                if (m != null && "result".equals(m.optString("kind")) && callId.equals(m.optString("id"))) {
                    if (m.optBoolean("ok", false)) {
                        JSONObject val = m.optJSONObject("value");
                        return val != null ? val : new JSONObject();
                    }
                    throw new IOException(m.optString("message", "İstek reddedildi"));
                }
            }
        }
    }

    private void sendRelayReply(
            String nodeId, String reqId, boolean ok, JSONObject value, String errorMsg) {
        try {
            JSONObject reply = new JSONObject().put("reqId", reqId).put("ok", ok);
            if (ok && value != null) reply.put("value", value);
            if (!ok && errorMsg != null) reply.put("error", errorMsg);
            Tasks.await(
                    Wearable.getMessageClient(this).sendMessage(
                            nodeId,
                            SovraWearCompanion.PATH_VOICE_RPC_REPLY,
                            reply.toString().getBytes(StandardCharsets.UTF_8)),
                    5,
                    TimeUnit.SECONDS);
        } catch (Throwable ignored) {
        }
    }
}
