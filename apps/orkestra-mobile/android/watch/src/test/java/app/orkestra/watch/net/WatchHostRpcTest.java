package app.orkestra.watch.net;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import app.orkestra.watch.crypto.RemoteCrypto;
import app.orkestra.watch.model.WatchTaskItem;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class WatchHostRpcTest {
    @Test
    public void parsesCreatedProjectSteeredTaskAndTrackedTasksFromVoiceResponse() throws Exception {
        JSONObject payload = new JSONObject()
                .put("transcript", "Hey Sovra yeni bir proje başlat adı Fatura Takip olsun")
                .put("wakeDetected", true)
                .put("commandText", "yeni bir proje başlat adı Fatura Takip olsun")
                .put("reply", new JSONObject()
                        .put("text", "Tamam, Fatura Takip projesini oluşturup görevi başlattım.")
                        .put("intent", "create_project")
                        .put("dispatchedTask", new JSONObject()
                                .put("projectId", "p1")
                                .put("projectName", "Fatura Takip")
                                .put("taskId", "t1")
                                .put("conversationId", "conv-watch-1")
                                .put("taskTitle", "Gelir gider tablosu")
                                .put("actionKind", "created_project")))
                .put("state", new JSONObject()
                        .put("trackedTasks", new JSONArray()
                                .put(new JSONObject()
                                        .put("conversationId", "conv-watch-1")
                                        .put("taskId", "t1")
                                        .put("projectId", "p1")
                                        .put("projectName", "Fatura Takip")
                                        .put("taskTitle", "Gelir gider tablosu")
                                        .put("status", "running")
                                        .put("summaryPreview", ""))));

        WatchHostRpc.VoiceResponse resp = WatchHostRpc.parseVoiceClipResponse(payload, "host-1");
        assertTrue(resp.ok);
        assertTrue(resp.wakeDetected);
        assertEquals("conv-watch-1", resp.conversationId);
        assertEquals("created_project", resp.actionKind);
        assertEquals("Yeni Proje · Fatura Takip", resp.buildActionBadge());
        assertEquals(1, resp.trackedTasks.size());
        WatchTaskItem task = resp.trackedTasks.get(0);
        assertEquals("Çalışıyor", task.statusLabelTr());

        JSONObject steeredPayload = new JSONObject()
                .put("message", new JSONObject()
                        .put("text", "Görevi güncelledim.")
                        .put("intent", "steer_task")
                        .put("dispatchedTask", new JSONObject()
                                .put("conversationId", "conv-watch-1")
                                .put("projectName", "Fatura Takip")
                                .put("taskTitle", "Gelir gider tablosu")
                                .put("actionKind", "steered")));
        WatchHostRpc.VoiceResponse steered =
                WatchHostRpc.parseSendMessageResponse(steeredPayload, "host-1", "tarih filtresi ekle");
        assertTrue(steered.ok);
        assertEquals("Güncellendi · Fatura Takip (Gelir gider tablosu)", steered.buildActionBadge());
    }

    @Test
    public void parsesOrkestraPairPayloadIntoHostConfig() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(RemoteCrypto.SECRET_BYTES);
        JSONObject pairJson = new JSONObject()
                .put("k", "orkestra-pair")
                .put("v", 1)
                .put("h", "host-uuid-1")
                .put("n", "Selim-Mac")
                .put("a", new JSONArray().put("192.168.1.25").put("100.80.1.5"))
                .put("p", 54321)
                .put("d", "device_watch_01")
                .put("s", RemoteCrypto.base64UrlEncode(secret));

        HostConfig cfg = HostConfig.parseSingleHost(pairJson);
        assertNotNull(cfg);
        assertTrue(cfg.isValid());
        assertEquals("Selim-Mac", cfg.hostName);
        assertEquals(54321, cfg.port);
        assertEquals("ws://192.168.1.25:54321/orkestra-remote/v1", HostConfig.urlFor(cfg.addresses.get(0), cfg.port));
    }

    @Test
    public void alwaysTriesMacFirstEvenWhenLastHostWasHuawei() {
        byte[] secret = RemoteCrypto.randomBytes(32);
        HostConfig huawei = new HostConfig("huawei-1", "Huawei",
                java.util.Collections.singletonList("10.0.0.1"), 4721, "dev-1", secret, null);
        HostConfig mac = new HostConfig("mac-1", "Selim-MacBook-Air",
                java.util.Collections.singletonList("10.0.0.2"), 4721, "dev-2", secret, null);
        java.util.List<HostConfig> ordered = WatchHostRpc.orderHosts(
                java.util.Arrays.asList(huawei, mac), "huawei-1", new java.util.HashMap<>(), 1_000L);
        assertEquals("mac-1", ordered.get(0).hostId);
        assertEquals("huawei-1", ordered.get(1).hostId);

        // Mac kimlik soğumasındaysa yedek olarak Huawei kullanılır.
        java.util.Map<String, Long> cooldown = new java.util.HashMap<>();
        cooldown.put("mac-1", 5_000L);
        java.util.List<HostConfig> fallback = WatchHostRpc.orderHosts(
                java.util.Arrays.asList(huawei, mac), "", cooldown, 1_000L);
        assertEquals(1, fallback.size());
        assertEquals("huawei-1", fallback.get(0).hostId);
    }
}
