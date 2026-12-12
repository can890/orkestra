package app.orkestra.watch.store;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import app.orkestra.watch.model.WatchTaskItem;
import app.orkestra.watch.net.HostConfig;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Galaxy Watch Hey Sovra tercihleri, canlı durum özeti, görev önbelleği ve Android Keystore ile
 * şifrelenmiş eşleşmiş bilgisayar deposu.
 */
public final class WatchPrefs {
    public static final String STATUS_OFF = "off";
    public static final String STATUS_STANDBY = "standby";
    public static final String STATUS_LISTENING = "listening";
    public static final String STATUS_THINKING = "thinking";
    public static final String STATUS_SPEAKING = "speaking";
    public static final String STATUS_TASK_DONE = "task_done";
    public static final String STATUS_OFFLINE = "offline";
    public static final String STATUS_UNPAIRED = "unpaired";
    public static final String STATUS_ERROR = "error";

    private static final String PREFS_NAME = "sovra_watch_prefs";
    private static final String KEY_WAKE_ENABLED = "wake_enabled";
    private static final String KEY_SPEAK_REPLIES = "speak_replies";
    private static final String KEY_ANNOUNCE_TASKS = "announce_tasks";
    private static final String KEY_SPEAKER_LOCK_ENABLED = "speaker_lock_enabled";
    private static final String KEY_LAST_STATUS = "last_status";
    private static final String KEY_LAST_TRANSCRIPT = "last_transcript";
    private static final String KEY_LAST_REPLY = "last_reply";
    private static final String KEY_LAST_ERROR = "last_error";
    private static final String KEY_LAST_HOST_ID = "last_host_id";
    private static final String KEY_LAST_HOST_NAME = "last_host_name";
    private static final String KEY_LAST_GOOD_ADDR_PREFIX = "last_good_addr_";
    private static final String KEY_LAST_ACTION_BADGE = "last_action_badge";
    private static final String KEY_LAST_CONVERSATION_ID = "last_conversation_id";
    private static final String KEY_TRACKED_TASKS_JSON = "tracked_tasks_json";
    private static final String KEY_HOSTS_ENC = "hosts_enc";
    private static final String KEYSTORE_ALIAS = "sovra_watch_hosts_aes";

    private final SharedPreferences prefs;

    public WatchPrefs(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    /** Saatte "Hey Sovra" dinlemesi varsayılan olarak açıktır. */
    public boolean isWakeEnabled() {
        return prefs.getBoolean(KEY_WAKE_ENABLED, true);
    }

    public void setWakeEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_WAKE_ENABLED, enabled).commit();
    }

    public boolean isSpeakRepliesEnabled() {
        return prefs.getBoolean(KEY_SPEAK_REPLIES, true);
    }

    public void setSpeakRepliesEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_SPEAK_REPLIES, enabled).apply();
    }

    public boolean isAnnounceTasksEnabled() {
        return prefs.getBoolean(KEY_ANNOUNCE_TASKS, true);
    }

    public void setAnnounceTasksEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_ANNOUNCE_TASKS, enabled).apply();
    }

    /** Masaüstünden öğrenilen son sahip-ses kilidi durumunu kalıcı olarak okur. */
    public boolean isSpeakerLockEnabled() {
        return prefs.getBoolean(KEY_SPEAKER_LOCK_ENABLED, false);
    }

    public void setSpeakerLockEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_SPEAKER_LOCK_ENABLED, enabled).apply();
    }

    public String getLastStatus() {
        return prefs.getString(KEY_LAST_STATUS, STATUS_STANDBY);
    }

    public void setLastStatus(String status) {
        prefs.edit().putString(KEY_LAST_STATUS, status == null ? STATUS_STANDBY : status).apply();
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

    public String getLastHostId() {
        return prefs.getString(KEY_LAST_HOST_ID, "");
    }

    public void setLastHostId(String hostId) {
        prefs.edit().putString(KEY_LAST_HOST_ID, hostId == null ? "" : hostId).apply();
    }

    public String getLastHostName() {
        return prefs.getString(KEY_LAST_HOST_NAME, "");
    }

    public void setLastHostName(String hostName) {
        prefs.edit().putString(KEY_LAST_HOST_NAME, hostName == null ? "" : hostName).apply();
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

    public String getLastActionBadge() {
        return prefs.getString(KEY_LAST_ACTION_BADGE, "");
    }

    public void setLastActionBadge(String badge) {
        prefs.edit().putString(KEY_LAST_ACTION_BADGE, badge == null ? "" : badge).apply();
    }

    public String getLastConversationId() {
        return prefs.getString(KEY_LAST_CONVERSATION_ID, "");
    }

    public void setLastConversationId(String conversationId) {
        prefs.edit().putString(
                KEY_LAST_CONVERSATION_ID,
                conversationId == null ? "" : conversationId).apply();
    }

    public List<WatchTaskItem> loadTrackedTasks() {
        String raw = prefs.getString(KEY_TRACKED_TASKS_JSON, "");
        if (raw == null || raw.trim().isEmpty()) return Collections.emptyList();
        try {
            return WatchTaskItem.parseList(new JSONArray(raw));
        } catch (Exception ignored) {
            return Collections.emptyList();
        }
    }

    public void saveTrackedTasks(List<WatchTaskItem> items) {
        try {
            prefs.edit()
                    .putString(KEY_TRACKED_TASKS_JSON, WatchTaskItem.serializeList(items).toString())
                    .apply();
        } catch (Exception ignored) {
        }
    }

    public List<HostConfig> loadHosts() {
        String stored = prefs.getString(KEY_HOSTS_ENC, null);
        if (stored == null) return new ArrayList<>();
        try {
            byte[] blob = Base64.decode(stored, Base64.NO_WRAP);
            if (blob.length < 13) return new ArrayList<>();
            byte[] iv = new byte[12];
            System.arraycopy(blob, 0, iv, 0, 12);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, iv));
            byte[] plain = cipher.doFinal(blob, 12, blob.length - 12);
            return HostConfig.parseHosts(new JSONArray(new String(plain, StandardCharsets.UTF_8)));
        } catch (Exception ignored) {
            return new ArrayList<>();
        }
    }

    public boolean saveHosts(List<HostConfig> hosts) {
        if (hosts == null || hosts.isEmpty()) {
            prefs.edit().remove(KEY_HOSTS_ENC).commit();
            return true;
        }
        try {
            byte[] plain = HostConfig.serializeHosts(hosts).toString().getBytes(StandardCharsets.UTF_8);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
            byte[] iv = cipher.getIV();
            byte[] sealed = cipher.doFinal(plain);
            byte[] blob = new byte[iv.length + sealed.length];
            System.arraycopy(iv, 0, blob, 0, iv.length);
            System.arraycopy(sealed, 0, blob, iv.length, sealed.length);
            prefs.edit().putString(KEY_HOSTS_ENC, Base64.encodeToString(blob, Base64.NO_WRAP)).commit();
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    /** Tekil `orkestra-pair` JSON yükünü mevcut bilgisayar listesine ekler veya günceller. */
    public boolean upsertHostFromPayloadJson(String rawJson) {
        if (rawJson == null || rawJson.trim().isEmpty()) return false;
        try {
            String trimmed = rawJson.trim();
            if (trimmed.startsWith("[")) {
                List<HostConfig> parsedList = HostConfig.parseHosts(new JSONArray(trimmed));
                if (parsedList.isEmpty()) return false;
                return saveHosts(parsedList);
            }
            HostConfig parsed = HostConfig.parseSingleHost(new JSONObject(trimmed));
            if (parsed == null || !parsed.isValid()) return false;
            List<HostConfig> existing = loadHosts();
            List<HostConfig> merged = new ArrayList<>();
            merged.add(parsed);
            for (HostConfig h : existing) {
                if (h != null && !parsed.hostId.equals(h.hostId)) {
                    merged.add(h);
                }
            }
            setLastHostId(parsed.hostId);
            setLastHostName(parsed.hostName);
            return saveHosts(merged);
        } catch (Exception ignored) {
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
