package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.app.Service;
import android.media.AudioManager;
import app.orkestra.mobile.agentnotify.HostConfig;
import app.orkestra.mobile.agentnotify.MiniWebSocket;
import app.orkestra.mobile.agentnotify.RemoteCrypto;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.Test;

public class HeySovraHostRpcTest {
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    @Test
    public void usesDedicatedHeySovraChannelAndValidatesWelcomeChannel() throws Exception {
        assertEquals("heySovra", HeySovraHostRpc.CHANNEL);
        assertTrue(HeySovraHostRpc.isAcceptedWelcomeChannel(new JSONObject().put("channel", "heySovra")));
        assertFalse(HeySovraHostRpc.isAcceptedWelcomeChannel(new JSONObject().put("channel", "notifications")));
        assertFalse(HeySovraHostRpc.isAcceptedWelcomeChannel(new JSONObject()));
        assertFalse(HeySovraHostRpc.isAcceptedWelcomeChannel(null));
    }

    @Test
    public void wakeServiceLifecycleRulesMatchOneShotAndContinuousPreferences() {
        assertEquals(Service.START_NOT_STICKY, HeySovraWakeService.startModeForPreference(false));
        assertEquals(Service.START_STICKY, HeySovraWakeService.startModeForPreference(true));

        assertTrue(HeySovraWakeService.shouldStopAfterOneShotCommand(false, false));
        assertFalse(HeySovraWakeService.shouldStopAfterOneShotCommand(true, false));
        assertFalse(HeySovraWakeService.shouldStopAfterOneShotCommand(false, true));

        assertTrue(HeySovraWakeService.shouldAutoStartOnAppResume(true, true, false));
        assertFalse(HeySovraWakeService.shouldAutoStartOnAppResume(true, true, true));
        assertFalse(HeySovraWakeService.shouldAutoStartOnAppResume(false, true, false));
        assertFalse(HeySovraWakeService.shouldAutoStartOnAppResume(true, false, false));

        assertEquals(3, HeySovraWakeService.WAKE_MIN_SPEECH_BLOCKS);
        assertEquals(5, HeySovraWakeService.WAKE_SILENCE_BLOCKS);
        assertEquals(6, HeySovraWakeService.CMD_SILENCE_BLOCKS);
        assertEquals(5, HeySovraWakeService.FOLLOWUP_SILENCE_BLOCKS);
        assertEquals(160L, HeySovraWakeService.CHIME_ECHO_DRAIN_MS);
        assertEquals(115.0, HeySovraWakeService.MIN_SPEECH_RMS, 1e-6);
        assertEquals(60, HeySovraWakeService.FOLLOWUP_START_WAIT_BLOCKS);
        assertEquals(5, HeySovraWakeService.MAX_FOLLOWUP_TURNS);

        // Ekran açık + kilitli değilken canlı SpeechRecognizer kullanılır; ekran kapalı veya kilitliyken AudioRecord korunur.
        assertTrue(HeySovraWakeService.shouldUseLiveDictationForOverlay(true, false, true));
        assertFalse(HeySovraWakeService.shouldUseLiveDictationForOverlay(false, false, true));
        assertFalse(HeySovraWakeService.shouldUseLiveDictationForOverlay(true, true, true));
        assertFalse(HeySovraWakeService.shouldUseLiveDictationForOverlay(true, false, false));

        // Canlı dikte duraklatma / devam ettirme bayrakları AudioRecord çakışmasını önler.
        HeySovraWakeService.pauseMicForLiveDictation();
        assertTrue(HeySovraWakeService.isLiveDictationMicPaused());
        assertTrue(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_NORMAL, false, true));
        HeySovraWakeService.resumeMicAfterLiveDictation();
        assertFalse(HeySovraWakeService.isLiveDictationMicPaused());
        assertFalse(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_NORMAL, false, false));

        assertTrue(HeySovraWakeService.isBareWakeTranscript("Hey Sovra"));
        assertTrue(HeySovraWakeService.isBareWakeTranscript("Hey sonra"));
        assertFalse(HeySovraWakeService.isBareWakeTranscript("Hey Sovra hava nasıl"));
        assertFalse(HeySovraWakeService.isBareWakeTranscript("evet onu yap"));

        assertFalse(HeySovraWakeService.shouldContinueFollowup(false, false, "devam et"));
        assertFalse(HeySovraWakeService.shouldContinueFollowup(true, true, "devam et"));
        assertFalse(HeySovraWakeService.shouldContinueFollowup(true, false, "kapat"));
        assertFalse(HeySovraWakeService.shouldContinueFollowup(true, false, "konuşmayı bitireyim"));
        assertTrue(HeySovraWakeService.shouldContinueFollowup(true, false, "projede testleri çalıştır"));

        Deque<String> recent = new ArrayDeque<>();
        assertTrue(HeySovraWakeService.recordAnnouncementIdIfNew(recent, "id-1", 16));
        assertFalse(HeySovraWakeService.recordAnnouncementIdIfNew(recent, "id-1", 16));
        for (int i = 2; i <= 17; i++) {
            assertTrue(HeySovraWakeService.recordAnnouncementIdIfNew(recent, "id-" + i, 16));
        }
        assertEquals(16, recent.size());
        // En eski kayıt (id-1) 16 sınırını aşınca düşer, id-17 hâlâ yinelenme korumasındadır.
        assertFalse(HeySovraWakeService.recordAnnouncementIdIfNew(recent, "id-17", 16));
        assertTrue(HeySovraWakeService.recordAnnouncementIdIfNew(recent, "id-1", 16));
    }

    @Test
    public void parsesSessionEndedFromTopLevelFlagOrEndConversationIntent() throws Exception {
        JSONObject byFlag = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject()
                        .put("transcript", "kapat")
                        .put("sessionEnded", true)
                        .put("reply", new JSONObject().put("text", "Tamamdır, konuşmayı kapattım.")));
        HeySovraHostRpc.VoiceClipResponse flagResp = HeySovraHostRpc.parseVoiceClipResponse(byFlag, "mac-1");
        assertTrue(flagResp.ok);
        assertTrue(flagResp.sessionEnded);
        assertEquals("Tamamdır, konuşmayı kapattım.", flagResp.reply);

        JSONObject byIntent = new JSONObject()
                .put("transcript", "görüşürüz")
                .put("reply", new JSONObject()
                        .put("text", "Görüşürüz, konuşmayı kapattım.")
                        .put("intent", "end_conversation"));
        HeySovraHostRpc.VoiceClipResponse intentResp = HeySovraHostRpc.parseVoiceClipResponse(byIntent, "mac-1");
        assertTrue(intentResp.ok);
        assertTrue(intentResp.sessionEnded);

        JSONObject normal = new JSONObject()
                .put("transcript", "hava nasıl")
                .put("reply", new JSONObject()
                        .put("text", "Güneşli.")
                        .put("intent", "chat"));
        HeySovraHostRpc.VoiceClipResponse normalResp = HeySovraHostRpc.parseVoiceClipResponse(normal, "mac-1");
        assertTrue(normalResp.ok);
        assertFalse(normalResp.sessionEnded);
    }

    @Test
    public void parsesSendMessageResponseWithDispatchedTaskAndSessionEnded() throws Exception {
        JSONObject raw = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject()
                        .put("sessionEnded", false)
                        .put("message", new JSONObject()
                                .put("text", "Orkestra projesinde başlattım.")
                                .put("intent", "dispatch_project_task")
                                .put("dispatchedTask", new JSONObject()
                                        .put("projectName", "Orkestra")
                                        .put("taskTitle", "Mini asistan")
                                        .put("conversationId", "conv-overlay-1"))));

        HeySovraHostRpc.VoiceClipResponse res =
                HeySovraHostRpc.parseSendMessageResponse(raw, "mac-1", "Yeni görev başlat");
        assertTrue(res.ok);
        assertFalse(res.sessionEnded);
        assertEquals("Yeni görev başlat", res.commandText);
        assertEquals("Orkestra projesinde başlattım.", res.reply);
        assertEquals("conv-overlay-1", res.conversationId);
        assertEquals("Orkestra", res.dispatchedProjectName);
        assertEquals("Mini asistan", res.dispatchedTaskTitle);

        JSONObject endRaw = new JSONObject()
                .put("message", new JSONObject()
                        .put("text", "Görüşürüz.")
                        .put("intent", "end_conversation"));
        HeySovraHostRpc.VoiceClipResponse endRes =
                HeySovraHostRpc.parseSendMessageResponse(endRaw, "mac-1", "kapat");
        assertTrue(endRes.ok);
        assertTrue(endRes.sessionEnded);
    }

    @Test
    public void macAlwaysWinsOverSelectedOrLastConnectedHuawei() {
        byte[] secret = RemoteCrypto.randomBytes(32);
        HostConfig huawei = new HostConfig(
                "huawei-1", "Huawei", Collections.singletonList("10.0.0.1"), 4721, "dev-1", secret);
        HostConfig mac = new HostConfig(
                "mac-1", "Selim-MacBook-Air", Collections.singletonList("10.0.0.2"), 4721, "dev-2", secret);
        List<HostConfig> all = Arrays.asList(huawei, mac);

        List<HostConfig> ordered = HeySovraHostRpc.orderHostsForReconnect(
                all, "huawei-1", "huawei-1", Collections.emptyMap(), Collections.emptyMap(), 1_000L);
        assertEquals("mac-1", ordered.get(0).hostId);
        assertEquals("huawei-1", ordered.get(1).hostId);
        assertEquals("mac-1", HeySovraHostRpc.pickPrimaryHost(all, "huawei-1").hostId);
        assertEquals("mac-1", HeySovraHostRpc.orderMacFirst(all).get(0).hostId);
    }

    @Test
    public void orderHostsForReconnectPrioritizesLastConnectedHostAndSkipsAuthCooldown() {
        byte[] secret = RemoteCrypto.randomBytes(32);
        HostConfig huawei = new HostConfig(
                "huawei-1", "Huawei", Collections.singletonList("10.0.0.1"), 4721, "dev-1", secret);
        HostConfig mac = new HostConfig(
                "mac-1", "MacBook", Collections.singletonList("10.0.0.2"), 4721, "dev-2", secret);
        HostConfig desktop = new HostConfig(
                "desk-1", "Desktop", Collections.singletonList("10.0.0.3"), 4721, "dev-3", secret);

        List<HostConfig> all = Arrays.asList(huawei, mac, desktop);
        Map<String, Long> cooldowns = new HashMap<>();

        // Son bağlanılan MacBook ilk sıraya alınmalı.
        List<HostConfig> preferredOrder = HeySovraHostRpc.orderHostsForReconnect(all, "mac-1", cooldowns, 10_000L);
        assertEquals(3, preferredOrder.size());
        assertEquals("mac-1", preferredOrder.get(0).hostId);
        assertEquals("huawei-1", preferredOrder.get(1).hostId);
        assertEquals("desk-1", preferredOrder.get(2).hostId);

        // Kimlik doğrulaması reddedilen Huawei soğuma süresince atlanmalı.
        cooldowns.put("huawei-1", 10_000L + HeySovraHostRpc.AUTH_REJECTED_COOLDOWN_MS);
        List<HostConfig> skippingHuawei = HeySovraHostRpc.orderHostsForReconnect(all, "mac-1", cooldowns, 20_000L);
        assertEquals(2, skippingHuawei.size());
        assertEquals("mac-1", skippingHuawei.get(0).hostId);
        assertEquals("desk-1", skippingHuawei.get(1).hostId);

        // Soğuma süresi dolunca Huawei yeniden aday listesine dönmeli.
        List<HostConfig> afterCooldown = HeySovraHostRpc.orderHostsForReconnect(
                all, "mac-1", cooldowns, 10_000L + HeySovraHostRpc.AUTH_REJECTED_COOLDOWN_MS + 1L);
        assertEquals(3, afterCooldown.size());
        assertEquals("mac-1", afterCooldown.get(0).hostId);
    }

    @Test
    public void persistsLastConnectedHostAndSkipsAuthRejectedHostOnFailover() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedAuthChannel = new AtomicReference<>("");
        AtomicReference<String> persistedHostId = new AtomicReference<>("");
        AtomicInteger rejectedAttempts = new AtomicInteger(0);
        CountDownLatch connectedLatch = new CountDownLatch(1);
        AtomicReference<String> connectedHostId = new AtomicReference<>("");

        try (MockHandshakeServer badHostServer =
                        new MockHandshakeServer(secret, "heySovra", new AtomicReference<>(""), true, rejectedAttempts);
                MockHandshakeServer goodHostServer =
                        new MockHandshakeServer(secret, "heySovra", receivedAuthChannel, false, null)) {
            HostConfig badHost = new HostConfig(
                    "huawei-stale",
                    // Adı Mac olduğu için önce denenir; kimliği reddedilince yedeğe geçilmeli.
                    "Mac Mini Stale",
                    Collections.singletonList("127.0.0.1"),
                    badHostServer.port(),
                    "dev-stale",
                    secret);
            HostConfig goodHost = new HostConfig(
                    "mac-air",
                    "Yedek Bilgisayar",
                    Collections.singletonList("127.0.0.1"),
                    goodHostServer.port(),
                    "dev-mac",
                    secret);

            AtomicReference<String> persistedGoodAddr = new AtomicReference<>("");
            HeySovraHostRpc.LastConnectedHostStore store = new HeySovraHostRpc.LastConnectedHostStore() {
                @Override
                public String getLastConnectedHostId() {
                    return persistedHostId.get();
                }

                @Override
                public void setLastConnectedHostId(String hostId) {
                    persistedHostId.set(hostId);
                }

                @Override
                public String getLastGoodAddress(String hostId) {
                    return "mac-air".equals(hostId) ? persistedGoodAddr.get() : "";
                }

                @Override
                public void setLastGoodAddress(String hostId, String address) {
                    if ("mac-air".equals(hostId)) persistedGoodAddr.set(address);
                }
            };

            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Arrays.asList(badHost, goodHost),
                    (connected, hostId, state, detail) -> {
                        if (connected) {
                            connectedHostId.set(hostId);
                            connectedLatch.countDown();
                        }
                    },
                    store);
            rpc.start();
            try {
                assertTrue("Expected failover to MacBook Air", connectedLatch.await(5, TimeUnit.SECONDS));
                assertEquals("mac-air", connectedHostId.get());
                assertEquals("mac-air", persistedHostId.get());
                assertEquals("127.0.0.1", persistedGoodAddr.get());
                assertEquals("heySovra", receivedAuthChannel.get());
                assertEquals(1, rejectedAttempts.get());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void connectsWhenServerEchoesHeySovraChannel() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedAuthChannel = new AtomicReference<>("");
        CountDownLatch connectedLatch = new CountDownLatch(1);
        AtomicReference<String> observedState = new AtomicReference<>("");

        try (MockHandshakeServer server = new MockHandshakeServer(secret, "heySovra", receivedAuthChannel)) {
            HostConfig host = new HostConfig(
                    "mac-test",
                    "Test Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-hey-sovra",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Collections.singletonList(host),
                    (connected, hostId, state, detail) -> {
                        if (connected) {
                            observedState.set(state);
                            connectedLatch.countDown();
                        }
                    });
            rpc.start();
            try {
                assertTrue("Expected heySovra handshake to connect", connectedLatch.await(5, TimeUnit.SECONDS));
                assertEquals("heySovra", receivedAuthChannel.get());
                assertEquals(HeySovraHostRpc.STATE_CONNECTED, observedState.get());
                assertTrue(rpc.isConnected());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void closesSocketAndMarksUnsupportedWhenLegacyServerOmitsOrMismatchesChannel() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedAuthChannel = new AtomicReference<>("");
        CountDownLatch unsupportedLatch = new CountDownLatch(1);
        AtomicReference<String> observedState = new AtomicReference<>("");

        try (MockHandshakeServer server = new MockHandshakeServer(secret, "", receivedAuthChannel)) {
            HostConfig host = new HostConfig(
                    "mac-legacy",
                    "Legacy Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-hey-sovra",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Collections.singletonList(host),
                    (connected, hostId, state, detail) -> {
                        if (HeySovraHostRpc.STATE_UNSUPPORTED.equals(state)) {
                            observedState.set(state);
                            unsupportedLatch.countDown();
                        }
                    });
            rpc.start();
            try {
                assertTrue(
                        "Expected unsupported state for legacy server",
                        unsupportedLatch.await(5, TimeUnit.SECONDS));
                assertEquals("heySovra", receivedAuthChannel.get());
                assertEquals(HeySovraHostRpc.STATE_UNSUPPORTED, observedState.get());
                assertEquals(HeySovraHostRpc.STATE_UNSUPPORTED, rpc.getConnectionState());
                assertFalse(rpc.isConnected());
                assertTrue("Expected client to close socket cleanly", server.awaitClientClose(3_000L));
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void dispatchesMobileAnnouncementAudioEventsAndFiltersDesktopEvents() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedAuthChannel = new AtomicReference<>("");
        AtomicReference<String> attachedTopic = new AtomicReference<>("");
        CountDownLatch announcementLatch = new CountDownLatch(1);
        List<String> receivedIds = new CopyOnWriteArrayList<>();
        AtomicReference<String> receivedAudio = new AtomicReference<>("");
        AtomicReference<String> receivedMime = new AtomicReference<>("");
        AtomicReference<String> receivedText = new AtomicReference<>("");

        List<JSONObject> eventsToPush = new ArrayList<>();
        // Masaüstü olayı filtrelenmeli.
        eventsToPush.add(new JSONObject()
                .put("type", "audio")
                .put("channel", "desktop")
                .put("announcement", true)
                .put("messageId", "ann-desktop-1")
                .put("audioBase64", "UklGRg==")
                .put("audioMimeType", "audio/wav")
                .put("announcementText", "Masaüstü anonsu"));
        // Normal (announcement: false) mobil ses olayı anons dinleyicisini tetiklememeli.
        eventsToPush.add(new JSONObject()
                .put("type", "audio")
                .put("channel", "mobile")
                .put("announcement", false)
                .put("messageId", "reply-mobile-1")
                .put("audioBase64", "UklGRg==")
                .put("audioMimeType", "audio/wav"));
        // Mobil otomatik anons olayı dinleyiciyi eksiksiz tetiklemeli.
        eventsToPush.add(new JSONObject()
                .put("type", "audio")
                .put("channel", "mobile")
                .put("announcement", true)
                .put("messageId", "ann-mobile-1")
                .put("audioBase64", "QUJDRA==")
                .put("audioMimeType", "audio/mpeg")
                .put("announcementText", "Görev tamamlandı."));

        try (MockHandshakeServer server = new MockHandshakeServer(
                secret, "heySovra", receivedAuthChannel, false, null, true, eventsToPush, attachedTopic)) {
            HostConfig host = new HostConfig(
                    "mac-events",
                    "Events Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-hey-sovra",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(() -> Collections.singletonList(host), null);
            rpc.setEventListener((messageId, audioBase64, audioMimeType, text) -> {
                receivedIds.add(messageId);
                receivedAudio.set(audioBase64);
                receivedMime.set(audioMimeType);
                receivedText.set(text);
                announcementLatch.countDown();
            });
            rpc.start();
            try {
                assertTrue(
                        "Expected mobile announcement audio event to trigger EventListener",
                        announcementLatch.await(5, TimeUnit.SECONDS));
                // Kısa bekleme: masaüstü/non-announcement olaylarının sonradan gelmediğinden emin ol.
                Thread.sleep(100L);
                assertEquals(HeySovraHostRpc.EVENTS_TOPIC, attachedTopic.get());
                assertEquals(Collections.singletonList("ann-mobile-1"), receivedIds);
                assertEquals("QUJDRA==", receivedAudio.get());
                assertEquals("audio/mpeg", receivedMime.get());
                assertEquals("Görev tamamlandı.", receivedText.get());
                assertTrue(rpc.isConnected());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void dispatchesMobileReplyDeltaEventsAndFiltersDesktopReplyDeltas() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedAuthChannel = new AtomicReference<>("");
        AtomicReference<String> attachedTopic = new AtomicReference<>("");
        CountDownLatch deltaLatch = new CountDownLatch(2);
        List<String> receivedDeltas = new CopyOnWriteArrayList<>();

        List<JSONObject> eventsToPush = new ArrayList<>();
        // Masaüstü reply-delta olayı filtrelenmeli.
        eventsToPush.add(new JSONObject()
                .put("type", "reply-delta")
                .put("channel", "desktop")
                .put("turnId", "turn-desktop-1")
                .put("text", "Masaüstü akışı"));
        // Mobil reply-delta olayları sırayla ulaşmalı.
        eventsToPush.add(new JSONObject()
                .put("type", "reply-delta")
                .put("channel", "mobile")
                .put("turnId", "turn-mob-1")
                .put("text", "Hava bugün"));
        eventsToPush.add(new JSONObject()
                .put("type", "reply-delta")
                .put("channel", "mobile")
                .put("turnId", "turn-mob-1")
                .put("text", "Hava bugün güneşli ve 22 derece."));

        try (MockHandshakeServer server = new MockHandshakeServer(
                secret, "heySovra", receivedAuthChannel, false, null, true, eventsToPush, attachedTopic)) {
            HostConfig host = new HostConfig(
                    "mac-delta",
                    "Delta Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-hey-sovra",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(() -> Collections.singletonList(host), null);
            rpc.setEventListener(new HeySovraHostRpc.EventListener() {
                @Override
                public void onAnnouncementAudio(
                        String messageId, String audioBase64, String audioMimeType, String text) {}

                @Override
                public void onReplyDelta(String turnId, String text) {
                    receivedDeltas.add(turnId + ":" + text);
                    deltaLatch.countDown();
                }
            });
            rpc.start();
            try {
                assertTrue("Expected mobile reply-delta events", deltaLatch.await(5, TimeUnit.SECONDS));
                Thread.sleep(80L);
                assertEquals(
                        Arrays.asList(
                                "turn-mob-1:Hava bugün",
                                "turn-mob-1:Hava bugün güneşli ve 22 derece."),
                        receivedDeltas);
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void keepsSessionConnectedWhenLegacyDesktopRejectsHeySovraEventsAttach() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedAuthChannel = new AtomicReference<>("");
        AtomicReference<String> attachedTopic = new AtomicReference<>("");
        CountDownLatch connectedLatch = new CountDownLatch(1);

        try (MockHandshakeServer server = new MockHandshakeServer(
                secret,
                "heySovra",
                receivedAuthChannel,
                false,
                null,
                false,
                Collections.emptyList(),
                attachedTopic)) {
            HostConfig host = new HostConfig(
                    "mac-no-events",
                    "Older HeySovra Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-hey-sovra",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Collections.singletonList(host),
                    (connected, hostId, state, detail) -> {
                        if (connected) connectedLatch.countDown();
                    });
            rpc.start();
            try {
                assertTrue(connectedLatch.await(5, TimeUnit.SECONDS));
                Thread.sleep(250L);
                assertEquals(HeySovraHostRpc.EVENTS_TOPIC, attachedTopic.get());
                assertTrue("Attach failure must not disconnect session", rpc.isConnected());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void failsOverImmediatelyWhenOneHostIsUnsupportedInsteadOfGlobalLockout() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> legacyChannel = new AtomicReference<>("");
        AtomicReference<String> modernChannel = new AtomicReference<>("");
        CountDownLatch connectedLatch = new CountDownLatch(1);
        AtomicReference<String> connectedHostId = new AtomicReference<>("");
        List<String> observedStates = new CopyOnWriteArrayList<>();

        try (MockHandshakeServer legacyServer = new MockHandshakeServer(secret, "", legacyChannel);
                MockHandshakeServer modernServer = new MockHandshakeServer(secret, "heySovra", modernChannel)) {
            HostConfig legacyHost = new HostConfig(
                    "mac-legacy",
                    "Legacy Mac",
                    Collections.singletonList("127.0.0.1"),
                    legacyServer.port(),
                    "dev-legacy",
                    secret);
            HostConfig modernHost = new HostConfig(
                    "huawei-modern",
                    "Huawei",
                    Collections.singletonList("127.0.0.1"),
                    modernServer.port(),
                    "dev-huawei",
                    secret);

            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Arrays.asList(legacyHost, modernHost),
                    (connected, hostId, state, detail) -> {
                        observedStates.add(state);
                        if (connected) {
                            connectedHostId.set(hostId);
                            connectedLatch.countDown();
                        }
                    });
            rpc.start();
            try {
                assertTrue("Expected immediate failover to modern Huawei host", connectedLatch.await(5, TimeUnit.SECONDS));
                assertEquals("huawei-modern", connectedHostId.get());
                assertEquals("huawei-modern", rpc.getConnectedHostId());
                assertFalse("Must not enter global STATE_UNSUPPORTED when another host supports heySovra",
                        observedStates.contains(HeySovraHostRpc.STATE_UNSUPPORTED));
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void classifiesOnlyExplicitAuthFailuresAsAuthRejectionAndAllowsRateLimitRetry() throws Exception {
        assertTrue(HeySovraHostRpc.isExplicitAuthFailureCode("auth-failed"));
        assertTrue(HeySovraHostRpc.isExplicitAuthFailureCode("AUTH_FAILED"));
        assertTrue(HeySovraHostRpc.isExplicitAuthFailureCode("auth_failed"));
        assertTrue(HeySovraHostRpc.isExplicitAuthFailureCode("unauthorized"));
        assertTrue(HeySovraHostRpc.isExplicitAuthFailureCode("REVOKED"));

        assertFalse(HeySovraHostRpc.isExplicitAuthFailureCode("RATE_LIMITED"));
        assertFalse(HeySovraHostRpc.isExplicitAuthFailureCode("INTERNAL_ERROR"));
        assertFalse(HeySovraHostRpc.isExplicitAuthFailureCode(""));
        assertFalse(HeySovraHostRpc.isExplicitAuthFailureCode(null));

        // 16 MB çerçeve limiti uzun WAV yanıtlarını kesmemeli.
        assertEquals(16 * 1024 * 1024, MiniWebSocket.MAX_MESSAGE_BYTES);

        // Tek seferlik overlay keepalive ve çağrı/dikte mikrofon bırakma kuralları.
        assertEquals(HeySovraWakeService.ONE_SHOT_OVERLAY_KEEPALIVE_MS, HeySovraWakeService.oneShotShutdownDelayMs(true));
        assertEquals(0L, HeySovraWakeService.oneShotShutdownDelayMs(false));
        assertTrue(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_IN_CALL, false));
        assertTrue(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_IN_COMMUNICATION, false));
        assertTrue(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_RINGTONE, false));
        assertTrue(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_NORMAL, true));
        assertFalse(HeySovraWakeService.shouldYieldMicrophone(AudioManager.MODE_NORMAL, false));
    }

    @Test
    public void canRestartCleanlyAfterShutdown() throws Exception {
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedChannel = new AtomicReference<>("");
        CountDownLatch firstConnect = new CountDownLatch(1);
        CountDownLatch secondConnect = new CountDownLatch(1);
        AtomicInteger connectCount = new AtomicInteger(0);

        try (MockHandshakeServer server = new MockHandshakeServer(secret, "heySovra", receivedChannel, 2)) {
            HostConfig host = new HostConfig(
                    "mac-restart",
                    "Mac Restart",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-restart",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Collections.singletonList(host),
                    (connected, hostId, state, detail) -> {
                        if (connected) {
                            int n = connectCount.incrementAndGet();
                            if (n == 1) firstConnect.countDown();
                            if (n == 2) secondConnect.countDown();
                        }
                    });

            rpc.start();
            assertTrue("First start should connect", firstConnect.await(5, TimeUnit.SECONDS));
            rpc.shutdown();
            Thread.sleep(100L);

            rpc.start();
            try {
                assertTrue("Second start after shutdown should reconnect cleanly", secondConnect.await(5, TimeUnit.SECONDS));
                assertTrue(rpc.isConnected());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void parsesDiscoveryPortAndAddressesAndPreferredHostOrdering() throws Exception {
        String gistJson = new JSONObject()
                .put("files", new JSONObject()
                        .put("sovra-endpoints.json", new JSONObject()
                                .put("content", new JSONObject()
                                        .put("hosts", new JSONObject()
                                                .put("huawei-1", new JSONObject()
                                                        .put("port", 4899)
                                                        .put("tunnelUrl", "wss://huawei.trycloudflare.com")
                                                        .put("addresses", Arrays.asList("100.64.0.10", "192.168.1.20"))))
                                        .toString())))
                .toString();

        HeySovraHostRpc.DiscoveryResult parsed = HeySovraHostRpc.parseDiscovery(gistJson, "huawei-1");
        assertEquals(4899, parsed.port);
        assertEquals(3, parsed.addresses.size());
        assertEquals("wss://huawei.trycloudflare.com", parsed.addresses.get(0));

        // Preferred host önceliklendirme ve per-host unsupported atlama.
        byte[] secret = RemoteCrypto.randomBytes(32);
        HostConfig mac = new HostConfig("mac-1", "Mac", Collections.singletonList("10.0.0.1"), 4721, "dev-1", secret);
        HostConfig huawei = new HostConfig("huawei-1", "Huawei", Collections.singletonList("10.0.0.2"), 4721, "dev-2", secret);
        List<HostConfig> both = Arrays.asList(mac, huawei);
        Map<String, Long> unsupported = new HashMap<>();
        unsupported.put("mac-1", 50_000L);

        assertFalse(HeySovraHostRpc.allHostsUnsupported(both, unsupported, 10_000L));
        List<HostConfig> eligible = HeySovraHostRpc.orderHostsForReconnect(
                both, "huawei-1", "mac-1", Collections.emptyMap(), unsupported, 10_000L);
        assertEquals(1, eligible.size());
        assertEquals("huawei-1", eligible.get(0).hostId);

        unsupported.put("huawei-1", 50_000L);
        assertTrue(HeySovraHostRpc.allHostsUnsupported(both, unsupported, 10_000L));
    }

    @Test
    public void parsesClaimWakeArbitrationResultsAndToleratesLegacyHosts() throws Exception {
        HeySovraHostRpc.ClaimWakeResult granted = HeySovraHostRpc.parseClaimWakeResult(
                new JSONObject().put("success", true).put("data", new JSONObject().put("granted", true)));
        assertTrue(granted.granted);
        assertFalse(granted.unsupported);

        HeySovraHostRpc.ClaimWakeResult activeOwnerSuppressed = HeySovraHostRpc.parseClaimWakeResult(
                new JSONObject()
                        .put("success", true)
                        .put("data", new JSONObject()
                                .put("granted", false)
                                .put("activeOwner", "desktop")
                                .put("owner", "mobile")));
        assertFalse(activeOwnerSuppressed.granted);
        assertEquals("desktop", activeOwnerSuppressed.owner);

        HeySovraHostRpc.ClaimWakeResult nullActiveOwner = HeySovraHostRpc.parseClaimWakeResult(
                new JSONObject()
                        .put("success", true)
                        .put("data", new JSONObject()
                                .put("granted", true)
                                .put("activeOwner", JSONObject.NULL)));
        assertTrue(nullActiveOwner.granted);
        assertEquals("", nullActiveOwner.owner);

        HeySovraHostRpc.ClaimWakeResult fallbackClaimedBy = HeySovraHostRpc.parseClaimWakeResult(
                new JSONObject()
                        .put("granted", false)
                        .put("activeOwner", JSONObject.NULL)
                        .put("claimedBy", "desktop"));
        assertFalse(fallbackClaimedBy.granted);
        assertEquals("desktop", fallbackClaimedBy.owner);

        HeySovraHostRpc.ClaimWakeResult suppressed = HeySovraHostRpc.parseClaimWakeResult(
                new JSONObject()
                        .put("success", true)
                        .put("data", new JSONObject().put("granted", false).put("owner", "desktop")));
        assertFalse(suppressed.granted);
        assertEquals("desktop", suppressed.owner);

        HeySovraHostRpc.ClaimWakeResult legacyError = HeySovraHostRpc.parseClaimWakeResult(
                new JSONObject().put("success", false).put("error", new JSONObject().put("code", "UNKNOWN_PROCEDURE")));
        assertTrue(legacyError.granted);
        assertTrue(legacyError.unsupported);
    }

    @Test
    public void forwardsAttachmentsInProcessVoiceClipPayloadAndOverWire() throws Exception {
        HeySovraContextCapture.Attachment screenshot = new HeySovraContextCapture.Attachment(
                HeySovraContextCapture.KIND_SCREENSHOT, "image/jpeg", "U0NS", "", "Ekran görüntüsü");
        HeySovraContextCapture.Attachment clipboard = new HeySovraContextCapture.Attachment(
                HeySovraContextCapture.KIND_CLIPBOARD, "text/plain", "", "Hata satırı 42", "Pano metni");

        JSONObject payloadWithAtts = HeySovraHostRpc.buildProcessVoiceClipInput(
                "QUFBQUFBQUFBQUFBQUFBQQ==",
                16_000,
                "command",
                "wake-mobile",
                true,
                Arrays.asList(screenshot, clipboard));
        assertTrue(payloadWithAtts.has("attachments"));
        org.json.JSONArray attsArr = payloadWithAtts.getJSONArray("attachments");
        assertEquals(2, attsArr.length());
        assertEquals("screenshot", attsArr.getJSONObject(0).getString("kind"));
        assertEquals("U0NS", attsArr.getJSONObject(0).getString("dataBase64"));
        assertEquals("clipboard", attsArr.getJSONObject(1).getString("kind"));
        assertEquals("Hata satırı 42", attsArr.getJSONObject(1).getString("text"));

        JSONObject payloadWithoutAtts = HeySovraHostRpc.buildProcessVoiceClipInput(
                "QUFBQUFBQUFBQUFBQUFBQQ==",
                16_000,
                "command",
                "wake-mobile",
                true,
                Collections.emptyList());
        assertFalse(payloadWithoutAtts.has("attachments"));

        // Canlı şifreli WebSocket bağlantısı üzerinden processVoiceClip ek aktarımını doğrula.
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedChannel = new AtomicReference<>("");
        AtomicReference<String> observedCallPath = new AtomicReference<>("");
        AtomicReference<JSONObject> observedCallInput = new AtomicReference<>(null);
        CountDownLatch connectedLatch = new CountDownLatch(1);

        try (MockHandshakeServer server = new MockHandshakeServer(
                secret,
                "heySovra",
                receivedChannel,
                false,
                null,
                true,
                Collections.emptyList(),
                null,
                1,
                observedCallPath,
                observedCallInput)) {
            HostConfig host = new HostConfig(
                    "mac-voice-att",
                    "Voice Att Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-voice-att",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(
                    () -> Collections.singletonList(host),
                    (connected, hostId, state, detail) -> {
                        if (connected) connectedLatch.countDown();
                    });
            rpc.start();
            try {
                assertTrue(connectedLatch.await(5, TimeUnit.SECONDS));
                HeySovraHostRpc.VoiceClipResponse res = rpc.processVoiceClip(
                        "QUFBQUFBQUFBQUFBQUFBQQ==",
                        16_000,
                        "command",
                        "wake-mobile",
                        true,
                        Arrays.asList(screenshot, clipboard));
                assertTrue(res.ok);
                assertEquals("Ekranı inceledim.", res.reply);
                assertEquals(HeySovraHostRpc.PROCESS_VOICE_CLIP_PATH, observedCallPath.get());
                JSONObject wireInput = observedCallInput.get();
                assertTrue(wireInput != null && wireInput.has("attachments"));
                assertEquals(2, wireInput.getJSONArray("attachments").length());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void parsesClientActionAndInlineApprovalsFromRpcResponses() throws Exception {
        assertEquals("heySovra.resolveConfirmation", HeySovraHostRpc.RESOLVE_CONFIRMATION_PATH);
        assertEquals("heySovra.resolveAgentPermission", HeySovraHostRpc.RESOLVE_AGENT_PERMISSION_PATH);

        JSONObject raw = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject()
                        .put("message", new JSONObject()
                                .put("id", "m-act-1")
                                .put("text", "WhatsApp açılıyor.")
                                .put("clientAction", new JSONObject()
                                        .put("type", "open_app")
                                        .put("params", new JSONObject().put("app", "WhatsApp"))))
                        .put("state", new JSONObject()
                                .put("pendingConfirmation", new JSONObject()
                                        .put("id", "conf-1")
                                        .put("actionType", "delete_branch")
                                        .put("summary", "Eski dalı silmek istiyor musun?")
                                        .put("createdAt", 1000L)
                                        .put("expiresAt", 2000L))
                                .put("pendingPermissions", new org.json.JSONArray()
                                        .put(new JSONObject()
                                                .put("requestId", "perm-1")
                                                .put("conversationId", "conv-9")
                                                .put("projectName", "Orkestra")
                                                .put("title", "Terminal komutu çalıştır")
                                                .put("detail", "pnpm test")
                                                .put("createdAt", 1500L)))));

        HeySovraHostRpc.VoiceClipResponse res =
                HeySovraHostRpc.parseSendMessageResponse(raw, "mac-1", "WhatsApp aç");
        assertTrue(res.ok);
        assertTrue(res.clientAction != null);
        assertEquals("open_app", res.clientAction.type);
        assertEquals("WhatsApp", res.clientAction.optString("app"));
        assertTrue(res.pendingConfirmation != null);
        assertEquals("conf-1", res.pendingConfirmation.id);
        assertEquals("Eski dalı silmek istiyor musun?", res.pendingConfirmation.summary);
        assertEquals(1, res.pendingPermissions.size());
        assertEquals("perm-1", res.pendingPermissions.get(0).requestId);
        assertEquals("Orkestra", res.pendingPermissions.get(0).projectName);

        HeySovraHostRpc.VoiceClipResponse resolved = HeySovraHostRpc.parseStateResolutionResponse(
                new JSONObject()
                        .put("messages", new org.json.JSONArray()
                                .put(new JSONObject().put("role", "assistant").put("text", "Onaylandı.")))
                        .put("pendingPermissions", new org.json.JSONArray()),
                "mac-1");
        assertTrue(resolved.ok);
        assertEquals("Onaylandı.", resolved.reply);
        assertTrue(resolved.pendingConfirmation == null);
        assertTrue(resolved.pendingPermissions.isEmpty());
    }

    @Test
    public void extractsConfirmedClientActionAndMessageIdFromResolveConfirmationStateAndDeduplicates()
            throws Exception {
        // 1) resolveConfirmation doğrudan HeySovraState döndürdüğünde son assistant mesajından clientAction + messageId çıkarılmalı.
        JSONObject stateWithConfirmedDial = new JSONObject()
                .put("messages", new org.json.JSONArray()
                        .put(new JSONObject()
                                .put("id", "m-user-1")
                                .put("role", "user")
                                .put("text", "Annemi ara"))
                        .put(new JSONObject()
                                .put("id", "m-ask-1")
                                .put("role", "assistant")
                                .put("text", "Annemi aramamı onaylıyor musun?"))
                        .put(new JSONObject()
                                .put("id", "m-dial-confirmed-1")
                                .put("role", "assistant")
                                .put("text", "Annemi arıyorum.")
                                .put("clientAction", new JSONObject()
                                        .put("type", "dial_contact")
                                        .put("params", new JSONObject().put("target", "Annem")))))
                .put("pendingConfirmation", JSONObject.NULL)
                .put("pendingPermissions", new org.json.JSONArray());

        HeySovraHostRpc.VoiceClipResponse resolved =
                HeySovraHostRpc.parseStateResolutionResponse(stateWithConfirmedDial, "mac-1");
        assertTrue(resolved.ok);
        assertEquals("Annemi arıyorum.", resolved.reply);
        assertEquals("m-dial-confirmed-1", resolved.replyMessageId);
        assertTrue(resolved.clientAction != null);
        assertEquals("dial_contact", resolved.clientAction.type);
        assertEquals("Annem", resolved.clientAction.optString("target"));
        assertTrue(resolved.pendingConfirmation == null);

        // 2) Zarflı { success: true, data: { state: ... } } cevabında da aynı çıkarım çalışmalı.
        JSONObject wrapped = new JSONObject()
                .put("success", true)
                .put("data", new JSONObject().put("state", stateWithConfirmedDial));
        HeySovraHostRpc.VoiceClipResponse resolvedWrapped =
                HeySovraHostRpc.parseStateResolutionResponse(wrapped, "mac-1");
        assertTrue(resolvedWrapped.ok);
        assertEquals("m-dial-confirmed-1", resolvedWrapped.replyMessageId);
        assertTrue(resolvedWrapped.clientAction != null);
        assertEquals("dial_contact", resolvedWrapped.clientAction.type);

        // 3) Son mesaj kullanıcı mesajıysa önceki assistant mesajının eski clientAction'ı tekrar çıkarılmamalı.
        JSONObject trailingUserState = new JSONObject()
                .put("messages", new org.json.JSONArray()
                        .put(new JSONObject()
                                .put("id", "m-old-dial")
                                .put("role", "assistant")
                                .put("text", "Aradım.")
                                .put("clientAction", new JSONObject()
                                        .put("type", "dial_contact")
                                        .put("params", new JSONObject().put("target", "Annem"))))
                        .put(new JSONObject()
                                .put("id", "m-user-2")
                                .put("role", "user")
                                .put("text", "Tamam")));
        HeySovraHostRpc.VoiceClipResponse trailingUserRes =
                HeySovraHostRpc.parseStateResolutionResponse(trailingUserState, "mac-1");
        assertTrue(trailingUserRes.ok);
        assertEquals("", trailingUserRes.replyMessageId);
        assertTrue(trailingUserRes.clientAction == null);

        // 4) WakeService dedupe kontrolü: aynı messageId hem RPC hem event yolundan gelse tek sefer yürütülür.
        Deque<String> recentExecuted = new ArrayDeque<>();
        assertTrue(HeySovraWakeService.shouldExecuteClientActionForMessage("", recentExecuted, "m-dial-confirmed-1", 16));
        assertFalse(HeySovraWakeService.shouldExecuteClientActionForMessage(
                "m-dial-confirmed-1", recentExecuted, "m-dial-confirmed-1", 16));
        assertTrue(HeySovraWakeService.shouldExecuteClientActionForMessage(
                "m-dial-confirmed-1", recentExecuted, "m-dial-confirmed-2", 16));
        assertFalse(HeySovraWakeService.shouldExecuteClientActionForMessage(
                "m-dial-confirmed-2", recentExecuted, "m-dial-confirmed-1", 16));

        // 5) Canlı WebSocket reply olayında onClientAction(messageId, action) hem messageId hem action taşımalı.
        byte[] secret = RemoteCrypto.randomBytes(32);
        AtomicReference<String> receivedChannel = new AtomicReference<>("");
        CountDownLatch actionLatch = new CountDownLatch(1);
        AtomicReference<String> eventMessageId = new AtomicReference<>("");
        AtomicReference<String> eventActionType = new AtomicReference<>("");
        JSONObject pushReplyEvent = new JSONObject()
                .put("type", "reply")
                .put("channel", "mobile")
                .put("messageId", "m-evt-dial-7")
                .put("message", new JSONObject()
                        .put("id", "m-evt-dial-7")
                        .put("role", "assistant")
                        .put("text", "Annemi arıyorum.")
                        .put("clientAction", new JSONObject()
                                .put("type", "dial_contact")
                                .put("params", new JSONObject().put("target", "Annem"))));

        try (MockHandshakeServer server = new MockHandshakeServer(
                secret,
                "heySovra",
                receivedChannel,
                false,
                null,
                true,
                Collections.singletonList(pushReplyEvent),
                null)) {
            HostConfig host = new HostConfig(
                    "mac-confirm-evt",
                    "Confirm Event Mac",
                    Collections.singletonList("127.0.0.1"),
                    server.port(),
                    "dev-confirm-evt",
                    secret);
            HeySovraHostRpc rpc = new HeySovraHostRpc(() -> Collections.singletonList(host), null);
            rpc.setEventListener(new HeySovraHostRpc.EventListener() {
                @Override
                public void onAnnouncementAudio(
                        String messageId, String audioBase64, String audioMimeType, String text) {}

                @Override
                public void onClientAction(String messageId, HeySovraPhoneActions.ClientAction action) {
                    eventMessageId.set(messageId);
                    eventActionType.set(action != null ? action.type : "");
                    actionLatch.countDown();
                }
            });
            rpc.start();
            try {
                assertTrue("Expected onClientAction with messageId", actionLatch.await(5, TimeUnit.SECONDS));
                assertEquals("m-evt-dial-7", eventMessageId.get());
                assertEquals("dial_contact", eventActionType.get());
            } finally {
                rpc.shutdown();
            }
        }
    }

    @Test
    public void parsesWave3StreamingAudioChunksAutoRelistenAndOrderedPlaybackQueue() throws Exception {
        // 1) Akışlı audio chunk ve autoRelisten ayrıştırması.
        JSONObject chunk0Json = new JSONObject()
                .put("type", "audio")
                .put("channel", "mobile")
                .put("messageId", "m-stream-1")
                .put("turnId", "turn-42")
                .put("chunkIndex", 0)
                .put("chunkCount", 2)
                .put("isFinalChunk", false)
                .put("audioBase64", "QUFB")
                .put("audioMimeType", "audio/wav");
        HeySovraHostRpc.AudioChunkEvent c0 = HeySovraHostRpc.parseAudioChunkEvent(chunk0Json);
        assertTrue(c0 != null);
        assertEquals("turn-42", c0.effectiveTurnKey());
        assertEquals(0, c0.chunkIndex);
        assertEquals(2, c0.chunkCount);
        assertFalse(c0.isFinalChunk);
        assertFalse(c0.autoRelisten);

        JSONObject chunk1Json = new JSONObject()
                .put("type", "audio")
                .put("channel", "mobile")
                .put("messageId", "m-stream-1")
                .put("turnId", "turn-42")
                .put("chunkIndex", 1)
                .put("chunkCount", 2)
                .put("isFinalChunk", true)
                .put("autoRelisten", true)
                .put("audioBase64", "QkJC")
                .put("audioMimeType", "audio/wav");
        HeySovraHostRpc.AudioChunkEvent c1 = HeySovraHostRpc.parseAudioChunkEvent(chunk1Json);
        assertTrue(c1 != null);
        assertEquals(1, c1.chunkIndex);
        assertTrue(c1.isFinalChunk);
        assertTrue(c1.autoRelisten);

        // 2) VoiceClipResponse & SendMessage autoRelisten bayrağı.
        HeySovraHostRpc.VoiceClipResponse voiceRelisten = HeySovraHostRpc.parseVoiceClipResponse(
                new JSONObject()
                        .put("transcript", "sunucuyu yeniden başlat")
                        .put("autoRelisten", true)
                        .put("reply", new JSONObject().put("id", "m-rel-1").put("text", "Onaylıyor musun?")),
                "mac-1");
        assertTrue(voiceRelisten.ok);
        assertTrue(voiceRelisten.autoRelisten);

        HeySovraHostRpc.VoiceClipResponse sendRelisten = HeySovraHostRpc.parseSendMessageResponse(
                new JSONObject()
                        .put("autoRelisten", true)
                        .put("message", new JSONObject().put("id", "m-rel-2").put("text", "Hangi proje?")),
                "mac-1",
                "görev başlat");
        assertTrue(sendRelisten.ok);
        assertTrue(sendRelisten.autoRelisten);

        // 3) OrderedChunkQueue: cümle 1 önce gelse bile cümle 0'ı bekler, 0 -> 1 -> 2 sırayla oynatır; cancelAll anında siler.
        HeySovraSpeaker.OrderedChunkQueue queue = new HeySovraSpeaker.OrderedChunkQueue();
        HeySovraSpeaker.QueuedChunk q1 = new HeySovraSpeaker.QueuedChunk(
                "turn-99", 1, 3, false, false, "QkJC", "audio/wav", "");
        HeySovraSpeaker.QueuedChunk q0 = new HeySovraSpeaker.QueuedChunk(
                "turn-99", 0, 3, false, false, "QUFB", "audio/wav", "");
        HeySovraSpeaker.QueuedChunk q2 = new HeySovraSpeaker.QueuedChunk(
                "turn-99", 2, 3, true, true, "Q0ND", "audio/wav", "");

        assertEquals(null, queue.enqueue(q1));
        assertTrue(queue.hasWaitingGap());
        HeySovraSpeaker.QueuedChunk first = queue.enqueue(q0);
        assertTrue(first != null);
        assertEquals(0, first.chunkIndex);
        int gen = queue.currentGeneration();

        assertEquals(null, queue.enqueue(q2));
        HeySovraSpeaker.QueuedChunk second = queue.onChunkFinished(gen);
        assertTrue(second != null);
        assertEquals(1, second.chunkIndex);

        HeySovraSpeaker.QueuedChunk third = queue.onChunkFinished(gen);
        assertTrue(third != null);
        assertEquals(2, third.chunkIndex);
        assertFalse(queue.isTurnFinished(gen));

        assertEquals(null, queue.onChunkFinished(gen));
        assertTrue(queue.isTurnFinished(gen));
        assertTrue(queue.isAutoRelistenOnComplete());

        // Barge-in / stopCurrent senaryosu: cancelAll kuyruğu ve autoRelisten bayrağını anında sıfırlar.
        queue.enqueue(new HeySovraSpeaker.QueuedChunk("turn-100", 0, 2, false, false, "QUFB", "audio/wav", ""));
        queue.enqueue(new HeySovraSpeaker.QueuedChunk("turn-100", 1, 2, true, true, "QkJC", "audio/wav", ""));
        assertTrue(queue.isActive());
        queue.cancelAll();
        assertFalse(queue.isActive());
        assertFalse(queue.isAutoRelistenOnComplete());
        assertEquals(0, queue.bufferedSize());

        // 4) Auto-relisten kararı: continuousEnabled=false olsa bile autoRelisten=true ise tekrar dinler; kapat/sessionEnded durdurur.
        assertTrue(HeySovraWakeService.shouldAutoRelisten(false, false, true, "sunucuyu başlat"));
        assertFalse(HeySovraWakeService.shouldAutoRelisten(false, false, false, "saat kaç"));
        assertFalse(HeySovraWakeService.shouldAutoRelisten(true, true, true, "tamam"));
        assertFalse(HeySovraWakeService.shouldAutoRelisten(true, false, true, "kapat"));
    }

    /** En küçük RFC 6455 şifreli el sıkışma test sunucusu. */
    private static final class MockHandshakeServer implements AutoCloseable {
        private final ServerSocket serverSocket;
        private final Thread thread;
        private final CountDownLatch clientClosed = new CountDownLatch(1);
        private volatile boolean stopped = false;

        private final boolean rejectAuth;
        private final AtomicInteger attemptCounter;
        private final Boolean attachOk;
        private final List<JSONObject> eventsAfterAttach;
        private final AtomicReference<String> observedAttachTopic;
        private final int maxAccepts;
        private final AtomicReference<String> observedCallPath;
        private final AtomicReference<JSONObject> observedCallInput;

        MockHandshakeServer(byte[] secret, String welcomeChannel, AtomicReference<String> receivedAuthChannel)
                throws IOException {
            this(secret, welcomeChannel, receivedAuthChannel, false, null, null, null, null, 1, null, null);
        }

        MockHandshakeServer(
                byte[] secret, String welcomeChannel, AtomicReference<String> receivedAuthChannel, int maxAccepts)
                throws IOException {
            this(secret, welcomeChannel, receivedAuthChannel, false, null, null, null, null, maxAccepts, null, null);
        }

        MockHandshakeServer(
                byte[] secret,
                String welcomeChannel,
                AtomicReference<String> receivedAuthChannel,
                boolean rejectAuth,
                AtomicInteger attemptCounter)
                throws IOException {
            this(secret, welcomeChannel, receivedAuthChannel, rejectAuth, attemptCounter, null, null, null, 1, null, null);
        }

        MockHandshakeServer(
                byte[] secret,
                String welcomeChannel,
                AtomicReference<String> receivedAuthChannel,
                boolean rejectAuth,
                AtomicInteger attemptCounter,
                Boolean attachOk,
                List<JSONObject> eventsAfterAttach,
                AtomicReference<String> observedAttachTopic)
                throws IOException {
            this(secret, welcomeChannel, receivedAuthChannel, rejectAuth, attemptCounter, attachOk,
                    eventsAfterAttach, observedAttachTopic, 1, null, null);
        }

        MockHandshakeServer(
                byte[] secret,
                String welcomeChannel,
                AtomicReference<String> receivedAuthChannel,
                boolean rejectAuth,
                AtomicInteger attemptCounter,
                Boolean attachOk,
                List<JSONObject> eventsAfterAttach,
                AtomicReference<String> observedAttachTopic,
                int maxAccepts,
                AtomicReference<String> observedCallPath,
                AtomicReference<JSONObject> observedCallInput)
                throws IOException {
            this.rejectAuth = rejectAuth;
            this.attemptCounter = attemptCounter;
            this.attachOk = attachOk;
            this.eventsAfterAttach = eventsAfterAttach;
            this.observedAttachTopic = observedAttachTopic;
            this.maxAccepts = Math.max(1, maxAccepts);
            this.observedCallPath = observedCallPath;
            this.observedCallInput = observedCallInput;
            this.serverSocket = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
            this.thread = new Thread(() -> runServer(secret, welcomeChannel, receivedAuthChannel), "mock-hs-ws");
            this.thread.setDaemon(true);
            this.thread.start();
        }

        int port() {
            return serverSocket.getLocalPort();
        }

        boolean awaitClientClose(long timeoutMs) throws InterruptedException {
            return clientClosed.await(timeoutMs, TimeUnit.MILLISECONDS);
        }

        private void runServer(byte[] secret, String welcomeChannel, AtomicReference<String> receivedAuthChannel) {
            try {
                for (int accepted = 0; accepted < maxAccepts && !stopped; accepted++) {
                    handleSingleClient(secret, welcomeChannel, receivedAuthChannel);
                }
            } finally {
                clientClosed.countDown();
            }
        }

        private void handleSingleClient(
                byte[] secret, String welcomeChannel, AtomicReference<String> receivedAuthChannel) {
            try (Socket client = serverSocket.accept()) {
                if (attemptCounter != null) attemptCounter.incrementAndGet();
                client.setSoTimeout(4_000);
                InputStream in = client.getInputStream();
                OutputStream out = client.getOutputStream();

                String wsKey = readHttpUpgradeAndExtractKey(in);
                String accept = RemoteCrypto.base64Encode(
                        MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).getBytes(StandardCharsets.ISO_8859_1)));
                String upgrade = "HTTP/1.1 101 Switching Protocols\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                out.write(upgrade.getBytes(StandardCharsets.ISO_8859_1));
                out.flush();

                Frame helloFrame = readClientFrame(in);
                JSONObject hello = new JSONObject(new String(helloFrame.payload, StandardCharsets.UTF_8));
                byte[] clientNonce = RemoteCrypto.base64UrlDecode(hello.getString("clientNonce"));
                byte[] serverNonce = RemoteCrypto.randomBytes(RemoteCrypto.NONCE_BYTES);
                JSONObject challenge = new JSONObject()
                        .put("t", "challenge")
                        .put("v", 1)
                        .put("serverNonce", RemoteCrypto.base64UrlEncode(serverNonce));
                writeServerFrame(out, 0x1, challenge.toString().getBytes(StandardCharsets.UTF_8));

                RemoteCrypto.ClientKeys keys = RemoteCrypto.deriveClientKeys(secret, clientNonce, serverNonce);
                RemoteCrypto.Opener serverOpener = new RemoteCrypto.Opener(keys.send, RemoteCrypto.DIRECTION_C2S);
                RemoteCrypto.Sealer serverSealer = new RemoteCrypto.Sealer(keys.receive, RemoteCrypto.DIRECTION_S2C);

                Frame authFrame = readClientFrame(in);
                JSONObject auth = new JSONObject(new String(serverOpener.open(authFrame.payload), StandardCharsets.UTF_8));
                receivedAuthChannel.set(auth.optString("channel", ""));

                if (rejectAuth) {
                    JSONObject err = new JSONObject().put("t", "error").put("code", "auth_failed");
                    writeServerFrame(out, 0x1, err.toString().getBytes(StandardCharsets.UTF_8));
                    return;
                }

                JSONObject welcome = new JSONObject()
                        .put("t", "welcome")
                        .put("v", 1)
                        .put("hostName", "Test Mac");
                if (welcomeChannel != null && !welcomeChannel.isEmpty()) {
                    welcome.put("channel", welcomeChannel);
                }
                writeServerFrame(out, 0x2, serverSealer.seal(welcome.toString().getBytes(StandardCharsets.UTF_8)));

                // İstemci kapatana kadar bekle; attach gelirse test yapılandırmasına göre yanıtla ve olay it.
                while (!stopped) {
                    Frame next = readClientFrame(in);
                    if (next.opcode == 0x8) {
                        break;
                    }
                    if (next.opcode == 0x2 && attachOk != null) {
                        JSONObject env = new JSONObject(new String(serverOpener.open(next.payload), StandardCharsets.UTF_8));
                        if ("wire".equals(env.optString("t"))) {
                            JSONObject wire = env.optJSONObject("m");
                            if (wire != null && "attach".equals(wire.optString("kind"))) {
                                String attachId = wire.optString("id", "");
                                String topic = wire.optString("topic", "");
                                if (observedAttachTopic != null) observedAttachTopic.set(topic);
                                JSONObject attachRes = new JSONObject()
                                        .put("kind", "result")
                                        .put("id", attachId)
                                        .put("ok", attachOk.booleanValue());
                                if (!attachOk.booleanValue()) {
                                    attachRes.put("code", "unsupported");
                                }
                                JSONObject resEnv = new JSONObject().put("t", "wire").put("m", attachRes);
                                writeServerFrame(
                                        out,
                                        0x2,
                                        serverSealer.seal(resEnv.toString().getBytes(StandardCharsets.UTF_8)));

                                if (attachOk.booleanValue() && eventsAfterAttach != null) {
                                    for (JSONObject event : eventsAfterAttach) {
                                        JSONObject updateWire = new JSONObject()
                                                .put("kind", "update")
                                                .put("topic", topic)
                                                .put("update", new JSONObject()
                                                        .put("delta", new JSONObject().put("event", event)));
                                        JSONObject updEnv = new JSONObject().put("t", "wire").put("m", updateWire);
                                        writeServerFrame(
                                                out,
                                                0x2,
                                                serverSealer.seal(updEnv.toString().getBytes(StandardCharsets.UTF_8)));
                                    }
                                }
                            } else if (wire != null && "call".equals(wire.optString("kind"))) {
                                String callId = wire.optString("id", "");
                                String path = wire.optString("path", "");
                                JSONObject inputObj = wire.optJSONObject("input");
                                if (observedCallPath != null) observedCallPath.set(path);
                                if (observedCallInput != null) observedCallInput.set(inputObj);
                                JSONObject callValue = new JSONObject()
                                        .put("transcript", "ekranı incele")
                                        .put("commandText", "ekranı incele")
                                        .put("reply", new JSONObject().put("id", "m-v1").put("text", "Ekranı inceledim."));
                                JSONObject callRes = new JSONObject()
                                        .put("kind", "result")
                                        .put("id", callId)
                                        .put("ok", true)
                                        .put("value", callValue);
                                JSONObject resEnv = new JSONObject().put("t", "wire").put("m", callRes);
                                writeServerFrame(
                                        out,
                                        0x2,
                                        serverSealer.seal(resEnv.toString().getBytes(StandardCharsets.UTF_8)));
                            }
                        }
                    }
                }
            } catch (Exception ignored) {
            }
        }

        private static String readHttpUpgradeAndExtractKey(InputStream in) throws IOException {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            int prev3 = 0, prev2 = 0, prev1 = 0, curr;
            while ((curr = in.read()) != -1) {
                buf.write(curr);
                if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && curr == '\n') break;
                prev3 = prev2;
                prev2 = prev1;
                prev1 = curr;
            }
            String headers = new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
            for (String line : headers.split("\r\n")) {
                if (line.toLowerCase().startsWith("sec-websocket-key:")) {
                    return line.substring("sec-websocket-key:".length()).trim();
                }
            }
            throw new IOException("missing Sec-WebSocket-Key");
        }

        private static final class Frame {
            final int opcode;
            final byte[] payload;

            Frame(int opcode, byte[] payload) {
                this.opcode = opcode;
                this.payload = payload;
            }
        }

        private static Frame readClientFrame(InputStream in) throws IOException {
            int b0 = in.read();
            if (b0 < 0) throw new EOFException();
            int b1 = in.read();
            if (b1 < 0) throw new EOFException();
            int opcode = b0 & 0x0f;
            boolean masked = (b1 & 0x80) != 0;
            int len = b1 & 0x7f;
            if (len == 126) {
                len = ((in.read() & 0xff) << 8) | (in.read() & 0xff);
            } else if (len == 127) {
                long full = 0;
                for (int i = 0; i < 8; i++) full = (full << 8) | (in.read() & 0xff);
                len = (int) full;
            }
            byte[] mask = new byte[4];
            if (masked) readFully(in, mask);
            byte[] payload = new byte[len];
            readFully(in, payload);
            if (masked) {
                for (int i = 0; i < len; i++) {
                    payload[i] = (byte) (payload[i] ^ mask[i & 3]);
                }
            }
            return new Frame(opcode, payload);
        }

        private static void readFully(InputStream in, byte[] target) throws IOException {
            int off = 0;
            while (off < target.length) {
                int r = in.read(target, off, target.length - off);
                if (r < 0) throw new EOFException();
                off += r;
            }
        }

        private static void writeServerFrame(OutputStream out, int opcode, byte[] payload) throws IOException {
            out.write(0x80 | (opcode & 0x0f));
            if (payload.length < 126) {
                out.write(payload.length);
            } else {
                out.write(126);
                out.write((payload.length >>> 8) & 0xff);
                out.write(payload.length & 0xff);
            }
            out.write(payload);
            out.flush();
        }

        @Override
        public void close() throws IOException {
            stopped = true;
            serverSocket.close();
        }
    }
}
