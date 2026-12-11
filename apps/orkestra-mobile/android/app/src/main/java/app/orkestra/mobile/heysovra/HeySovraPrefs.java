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
import java.util.Collections;
import java.util.List;
import java.util.UUID;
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
    private static final String KEY_HEADSET_TRIGGER_ENABLED = "headset_trigger_enabled";
    private static final String KEY_LOCAL_WAKE_ONLY_ENABLED = "local_wake_only_enabled";
    private static final String KEY_SPEAKER_LOCK_ENABLED = "speaker_lock_enabled";
    private static final String KEY_PENDING_ATLAS_NOTES = "pending_offline_atlas_notes";
    public static final int MAX_PENDING_ATLAS_NOTES = 20;
    private static final String KEY_LAST_STATUS = "last_status";
    private static final String KEY_LAST_TRANSCRIPT = "last_transcript";
    private static final String KEY_LAST_REPLY = "last_reply";
    private static final String KEY_LAST_ERROR = "last_error";
    private static final String KEY_LAST_CONVERSATION_ID = "last_conversation_id";
    private static final String KEY_LAST_HOST_ID = "last_host_id";
    private static final String KEY_LAST_CONNECTED_HOST_ID = "last_connected_host_id";
    private static final String KEY_PREFERRED_HOST_ID = "preferred_host_id";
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

    /** Çevrimdışıyken kuyruğa alınan gizli olmayan Atlas notu kaydı. */
    public static final class OfflineAtlasNote {
        public final String id;
        public final String text;
        public final long createdAt;

        public OfflineAtlasNote(String id, String text, long createdAt) {
            this.id = id == null ? "" : id.trim();
            this.text = text == null ? "" : text.trim();
            this.createdAt = createdAt;
        }
    }

    public boolean isHeadsetTriggerEnabled() {
        return prefs.getBoolean(KEY_HEADSET_TRIGGER_ENABLED, false);
    }

    public void setHeadsetTriggerEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_HEADSET_TRIGGER_ENABLED, enabled).apply();
    }

    public boolean isLocalWakeOnlyEnabled() {
        return prefs.getBoolean(KEY_LOCAL_WAKE_ONLY_ENABLED, false);
    }

    public void setLocalWakeOnlyEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_LOCAL_WAKE_ONLY_ENABLED, enabled).apply();
    }

    /** Masaüstünden öğrenilen son sahip-ses kilidi durumunu kalıcı olarak okur. */
    public boolean isSpeakerLockEnabled() {
        return prefs.getBoolean(KEY_SPEAKER_LOCK_ENABLED, false);
    }

    public void setSpeakerLockEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_SPEAKER_LOCK_ENABLED, enabled).apply();
    }

    public List<OfflineAtlasNote> loadPendingOfflineAtlasNotes() {
        return parsePendingAtlasNotesJson(prefs.getString(KEY_PENDING_ATLAS_NOTES, ""));
    }

    public int getPendingOfflineNoteCount() {
        return loadPendingOfflineAtlasNotes().size();
    }

    public synchronized boolean enqueueOfflineAtlasNote(String noteText) {
        String clean = noteText == null ? "" : noteText.trim();
        if (clean.isEmpty()) return false;
        List<OfflineAtlasNote> current = new ArrayList<>(loadPendingOfflineAtlasNotes());
        List<OfflineAtlasNote> updated = appendPendingAtlasNote(
                current, clean, System.currentTimeMillis(), MAX_PENDING_ATLAS_NOTES);
        prefs.edit().putString(KEY_PENDING_ATLAS_NOTES, serializePendingAtlasNotesJson(updated)).apply();
        return true;
    }

    public synchronized void removePendingOfflineAtlasNote(String noteId) {
        if (noteId == null || noteId.trim().isEmpty()) return;
        String cleanId = noteId.trim();
        List<OfflineAtlasNote> current = loadPendingOfflineAtlasNotes();
        if (current.isEmpty()) return;
        List<OfflineAtlasNote> remaining = new ArrayList<>(current.size());
        for (OfflineAtlasNote item : current) {
            if (!cleanId.equals(item.id)) {
                remaining.add(item);
            }
        }
        if (remaining.isEmpty()) {
            prefs.edit().remove(KEY_PENDING_ATLAS_NOTES).apply();
        } else {
            prefs.edit().putString(KEY_PENDING_ATLAS_NOTES, serializePendingAtlasNotesJson(remaining)).apply();
        }
    }

    public synchronized void clearPendingOfflineAtlasNotes() {
        prefs.edit().remove(KEY_PENDING_ATLAS_NOTES).apply();
    }

    /** Saf JVM yardımcı: kuyruğa yeni not ekler ve üst sınırı (20) koruyarak en eskiyi düşürür. */
    static List<OfflineAtlasNote> appendPendingAtlasNote(
            List<OfflineAtlasNote> existing, String noteText, long nowMs, int maxItems) {
        String clean = noteText == null ? "" : noteText.trim();
        List<OfflineAtlasNote> out = existing == null
                ? new ArrayList<>()
                : new ArrayList<>(existing);
        if (clean.isEmpty()) {
            return Collections.unmodifiableList(out);
        }
        if (clean.length() > 1_000) {
            clean = clean.substring(0, 1_000);
        }
        String id = "atlas_" + nowMs + "_" + UUID.randomUUID().toString().substring(0, 6);
        out.add(new OfflineAtlasNote(id, clean, nowMs));
        int cap = Math.max(1, maxItems);
        while (out.size() > cap) {
            out.remove(0);
        }
        return Collections.unmodifiableList(out);
    }

    static String serializePendingAtlasNotesJson(List<OfflineAtlasNote> notes) {
        JSONArray array = new JSONArray();
        if (notes != null) {
            for (OfflineAtlasNote note : notes) {
                if (note == null || note.text.isEmpty()) continue;
                try {
                    array.put(new JSONObject()
                            .put("id", note.id)
                            .put("text", note.text)
                            .put("createdAt", note.createdAt));
                } catch (Exception ignored) {
                }
            }
        }
        return array.toString();
    }

    static List<OfflineAtlasNote> parsePendingAtlasNotesJson(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return Collections.emptyList();
        }
        try {
            JSONArray array = new JSONArray(raw);
            List<OfflineAtlasNote> out = new ArrayList<>();
            for (int i = 0; i < array.length() && out.size() < MAX_PENDING_ATLAS_NOTES; i++) {
                JSONObject obj = array.optJSONObject(i);
                if (obj == null) continue;
                String id = obj.optString("id", "").trim();
                String text = obj.optString("text", "").trim();
                long createdAt = obj.optLong("createdAt", 0L);
                if (text.isEmpty()) continue;
                if (id.isEmpty()) id = "atlas_" + i;
                out.add(new OfflineAtlasNote(id, text, createdAt));
            }
            return Collections.unmodifiableList(out);
        } catch (Exception ignored) {
            return Collections.emptyList();
        }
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

    public String getPreferredHostId() {
        return prefs.getString(KEY_PREFERRED_HOST_ID, "");
    }

    public void setPreferredHostId(String hostId) {
        String clean = hostId == null ? "" : hostId.trim();
        if (clean.isEmpty()) {
            prefs.edit().remove(KEY_PREFERRED_HOST_ID).apply();
        } else {
            prefs.edit().putString(KEY_PREFERRED_HOST_ID, clean).apply();
        }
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
            SharedPreferences.Editor editor = prefs.edit()
                    .remove(KEY_HOSTS)
                    .remove(KEY_PREFERRED_HOST_ID)
                    .remove(KEY_LAST_CONNECTED_HOST_ID)
                    .remove(KEY_LAST_HOST_ID)
                    .remove(KEY_LAST_CONVERSATION_ID);
            for (String key : prefs.getAll().keySet()) {
                if (key != null && key.startsWith(KEY_LAST_GOOD_ADDR_PREFIX)) {
                    editor.remove(key);
                }
            }
            editor.commit();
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
