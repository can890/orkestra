package app.orkestra.watch.net;

import app.orkestra.watch.crypto.RemoteCrypto;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Saatin bağlanacağı eşleşmiş Sovra bilgisayarı. Eşleştirme sırrı (32 bayt) yalnızca Keystore
 * ile şifreli depoda ve bellekte tutulur; hiçbir koşulda loglanmaz.
 */
public final class HostConfig {
    public static final String REMOTE_PATH = "/orkestra-remote/v1";
    private static final int MAX_HOSTS = 8;

    public final String hostId;
    public final String hostName;
    public final List<String> addresses;
    public final int port;
    public final String deviceId;
    public final byte[] secret;
    public final String discoveryUrl;

    public HostConfig(
            String hostId,
            String hostName,
            List<String> addresses,
            int port,
            String deviceId,
            byte[] secret,
            String discoveryUrl) {
        this.hostId = hostId == null ? "" : hostId.trim();
        this.hostName = hostName == null ? "" : hostName.trim();
        this.addresses = Collections.unmodifiableList(new ArrayList<>(addresses));
        this.port = port;
        this.deviceId = deviceId == null ? "" : deviceId.trim();
        this.secret = secret == null ? new byte[0] : secret.clone();
        this.discoveryUrl = normalizeDiscoveryUrl(discoveryUrl);
    }

    private static String normalizeDiscoveryUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("https://")) return null;
        return trimmed;
    }

    public boolean isValid() {
        return !hostId.isEmpty()
                && deviceId.matches("^[A-Za-z0-9_-]{8,64}$")
                && secret.length == RemoteCrypto.SECRET_BYTES
                && port >= 1
                && port <= 65535
                && !addresses.isEmpty();
    }

    public static String urlFor(String address, int port) {
        if (address.startsWith("wss://") || address.startsWith("ws://")) {
            int schemeEnd = address.indexOf("://") + 3;
            int slash = address.indexOf('/', schemeEnd);
            if (slash < 0 || slash == address.length() - 1) {
                String base = slash < 0 ? address : address.substring(0, slash);
                return base + REMOTE_PATH;
            }
            return address;
        }
        String host = address.contains(":") && !address.startsWith("[") ? "[" + address + "]" : address;
        return "ws://" + host + ":" + port + REMOTE_PATH;
    }

    public static List<HostConfig> parseHosts(JSONArray array) {
        List<HostConfig> out = new ArrayList<>();
        if (array == null) return out;
        for (int i = 0; i < array.length() && out.size() < MAX_HOSTS; i++) {
            JSONObject item = array.optJSONObject(i);
            if (item == null) continue;
            HostConfig parsed = parseSingleHost(item);
            if (parsed != null && parsed.isValid()) {
                out.add(parsed);
            }
        }
        return out;
    }

    /** Hem dahili HostConfig JSON'unu hem de `orkestra-pair` eşleştirme yükünü çözer. */
    public static HostConfig parseSingleHost(JSONObject item) {
        if (item == null) return null;
        if ("orkestra-pair".equals(item.optString("k", ""))) {
            if (item.optInt("v", 0) != 1) return null;
            List<String> addresses = new ArrayList<>();
            JSONArray rawA = item.optJSONArray("a");
            if (rawA != null) {
                for (int j = 0; j < rawA.length() && addresses.size() < 6; j++) {
                    String addr = rawA.optString(j, "").trim();
                    if (!addr.isEmpty() && !addr.startsWith("ws://")) addresses.add(addr);
                }
            }
            byte[] secret = RemoteCrypto.base64UrlDecode(item.optString("s", ""));
            if (secret == null) return null;
            String discovery = item.optString("u", "").trim();
            HostConfig cfg = new HostConfig(
                    item.optString("h", ""),
                    item.optString("n", "Bilgisayar"),
                    addresses,
                    item.optInt("p", 0),
                    item.optString("d", ""),
                    secret,
                    discovery.isEmpty() ? null : discovery);
            return cfg.isValid() ? cfg : null;
        }

        JSONArray rawAddresses = item.optJSONArray("addresses");
        List<String> addresses = new ArrayList<>();
        if (rawAddresses != null) {
            for (int j = 0; j < rawAddresses.length() && addresses.size() < 6; j++) {
                String address = rawAddresses.optString(j, "").trim();
                if (!address.isEmpty() && !address.startsWith("ws://")) addresses.add(address);
            }
        }
        byte[] secret = RemoteCrypto.base64UrlDecode(item.optString("secret", ""));
        if (secret == null) return null;
        String discoveryUrl = item.optString("discoveryUrl", "").trim();
        HostConfig cfg = new HostConfig(
                item.optString("hostId", ""),
                item.optString("hostName", ""),
                addresses,
                item.optInt("port", 0),
                item.optString("deviceId", ""),
                secret,
                discoveryUrl.isEmpty() ? null : discoveryUrl);
        return cfg.isValid() ? cfg : null;
    }

    public static JSONArray serializeHosts(List<HostConfig> hosts) throws Exception {
        JSONArray array = new JSONArray();
        if (hosts == null) return array;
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
