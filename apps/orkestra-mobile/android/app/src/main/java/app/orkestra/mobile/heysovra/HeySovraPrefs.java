package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import app.orkestra.mobile.agentnotify.AgentNotifyStore;
import app.orkestra.mobile.agentnotify.HostConfig;
import app.orkestra.mobile.agentnotify.RemoteCrypto;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Hey Sovra arka plan servisi tercihleri, canlı durum özeti ve Android Keystore ile şifreli
 * eşleşmiş bilgisayar deposu. Bildirim servisi kapalı olsa dahi ekran kapalıyken bağlanabilir.
 */
public final class HeySovraPrefs {
    public static final String STATUS_OFF = "off";
    public static final String STATUS_LISTENING = "listening";
    public static final String STATUS_WAKE = "wake";
    public static final String STATUS_THINKING = "thinking";
    public static final String STATUS_SPEAKING = "speaking";
    public static final String STATUS_OFFLINE = "offline";
    public static final String STATUS_UNSUPPORTED = "unsupported";
    public static final String STATUS_ERROR = "error";

    private static final String PREFS_NAME = "orkestra_hey_sovra";
    private static final String KEY_ENABLED = "enabled";
    private static final String KEY_SPEAK_WHEN_LOCKED = "speak_when_locked";
    private static final String KEY_LAST_STATUS = "last_status";
    private static final String KEY_LAST_TRANSCRIPT = "last_transcript";
    private static final String KEY_LAST_REPLY = "last_reply";
    private static final String KEY_LAST_ERROR = "last_error";
    private static final String KEY_LAST_CONVERSATION_ID = "last_conversation_id";
    private static final String KEY_LAST_HOST_ID = "last_host_id";
    private static final String KEY_LAST_CONNECTED_HOST_ID = "last_connected_host_id";
    private static final String KEY_LAST_GOOD_ADDR_PREFIX = "last_good_addr_";
    private static final String KEY_HOSTS = "hosts_enc";
    private static final String KEYSTORE_ALIAS = "orkestra_hey_sovra_hosts";

    private final SharedPreferences prefs;

    public HeySovraPrefs(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public static boolean isEnabled(Context context) {
        return new HeySovraPrefs(context).isEnabled();
    }

    public boolean isEnabled() {
        return prefs.getBoolean(KEY_ENABLED, false);
    }

    public void setEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_ENABLED, enabled).commit();
    }

    public boolean isSpeakWhenLocked() {
        return prefs.getBoolean(KEY_SPEAK_WHEN_LOCKED, true);
    }

    public void setSpeakWhenLocked(boolean speakWhenLocked) {
        prefs.edit().putBoolean(KEY_SPEAK_WHEN_LOCKED, speakWhenLocked).apply();
    }

    public String getLastStatus() {
        return prefs.getString(KEY_LAST_STATUS, STATUS_OFF);
    }

    public void setLastStatus(String status) {
        prefs.edit().putString(KEY_LAST_STATUS, status == null ? STATUS_OFF : status).apply();
    }

    public String getLastTranscript() {
        return prefs.getString(KEY_LAST_TRANSCRIPT, "");
    }

    public void setLastTranscript(String transcript) {
        prefs.edit().putString(KEY_LAST_TRANSCRIPT, transcript == null ? "" : transcript).apply();
    }

    public String getLastReply() {
        return prefs.getString(KEY_LAST_REPLY, "");
    }

    public void setLastReply(String reply) {
        prefs.edit().putString(KEY_LAST_REPLY, reply == null ? "" : reply).apply();
    }

    public String getLastError() {
        return prefs.getString(KEY_LAST_ERROR, "");
    }

    public void setLastError(String error) {
        prefs.edit().putString(KEY_LAST_ERROR, error == null ? "" : error).apply();
    }

    public String getLastConversationId() {
        return prefs.getString(KEY_LAST_CONVERSATION_ID, "");
    }

    public void setLastConversation(String hostId, String conversationId) {
        prefs.edit()
                .putString(KEY_LAST_HOST_ID, hostId == null ? "" : hostId)
                .putString(KEY_LAST_CONVERSATION_ID, conversationId == null ? "" : conversationId)
                .apply();
    }

    public String getLastHostId() {
        return prefs.getString(KEY_LAST_HOST_ID, "");
    }

    public String getLastConnectedHostId() {
        return prefs.getString(KEY_LAST_CONNECTED_HOST_ID, "");
    }

    public void setLastConnectedHostId(String hostId) {
        prefs.edit().putString(KEY_LAST_CONNECTED_HOST_ID, hostId == null ? "" : hostId).apply();
    }

    public String getLastGoodAddress(String hostId) {
        if (hostId == null || hostId.isEmpty()) return "";
        return prefs.getString(KEY_LAST_GOOD_ADDR_PREFIX + hostId, "");
    }

    public void setLastGoodAddress(String hostId, String address) {
        if (hostId == null || hostId.isEmpty()) return;
        String key = KEY_LAST_GOOD_ADDR_PREFIX + hostId;
        if (address == null || address.trim().isEmpty()) {
            prefs.edit().remove(key).apply();
        } else {
            prefs.edit().putString(key, address.trim()).apply();
        }
    }

    /** Hey Sovra kendi şifreli deposundaki bilgisayarları okur; boşsa AgentNotifyStore'a düşer. */
    public static List<HostConfig> resolveHosts(Context context) {
        List<HostConfig> own = new HeySovraPrefs(context).loadHosts();
        if (!own.isEmpty()) return own;
        return new AgentNotifyStore(context).loadHosts();
    }

    public List<HostConfig> loadHosts() {
        String stored = prefs.getString(KEY_HOSTS, null);
        if (stored == null) return new ArrayList<>();
        try {
            byte[] blob = Base64.decode(stored, Base64.NO_WRAP);
            if (blob.length < 13) return new ArrayList<>();
            byte[] iv = new byte[12];
            System.arraycopy(blob, 0, iv, 0, 12);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, iv));
            byte[] plain = cipher.doFinal(blob, 12, blob.length - 12);
            return AgentNotifyStore.parseHosts(new JSONArray(new String(plain, StandardCharsets.UTF_8)));
        } catch (Exception error) {
            return new ArrayList<>();
        }
    }

    public boolean saveHosts(List<HostConfig> hosts) {
        if (hosts == null || hosts.isEmpty()) {
            prefs.edit().remove(KEY_HOSTS).apply();
            return true;
        }
        try {
            JSONArray array = new JSONArray();
            for (HostConfig host : hosts) {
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
            byte[] plain = array.toString().getBytes(StandardCharsets.UTF_8);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
            byte[] iv = cipher.getIV();
            byte[] sealed = cipher.doFinal(plain);
            byte[] blob = new byte[iv.length + sealed.length];
            System.arraycopy(iv, 0, blob, 0, iv.length);
            System.arraycopy(sealed, 0, blob, iv.length, sealed.length);
            prefs.edit().putString(KEY_HOSTS, Base64.encodeToString(blob, Base64.NO_WRAP)).apply();
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    private static SecretKey keystoreKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        KeyStore.Entry entry = keyStore.getEntry(KEYSTORE_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry) {
            return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
                        KEYSTORE_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }
}
