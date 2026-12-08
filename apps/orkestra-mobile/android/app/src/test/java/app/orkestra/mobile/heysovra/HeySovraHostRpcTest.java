package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.app.Service;
import app.orkestra.mobile.agentnotify.HostConfig;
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
        assertEquals(115.0, HeySovraWakeService.MIN_SPEECH_RMS, 1e-6);
        assertEquals(60, HeySovraWakeService.FOLLOWUP_START_WAIT_BLOCKS);
        assertEquals(5, HeySovraWakeService.MAX_FOLLOWUP_TURNS);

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
                    "Huawei Stale",
                    Collections.singletonList("127.0.0.1"),
                    badHostServer.port(),
                    "dev-stale",
                    secret);
            HostConfig goodHost = new HostConfig(
                    "mac-air",
                    "MacBook Air",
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

        MockHandshakeServer(byte[] secret, String welcomeChannel, AtomicReference<String> receivedAuthChannel)
                throws IOException {
            this(secret, welcomeChannel, receivedAuthChannel, false, null, null, null, null);
        }

        MockHandshakeServer(
                byte[] secret,
                String welcomeChannel,
                AtomicReference<String> receivedAuthChannel,
                boolean rejectAuth,
                AtomicInteger attemptCounter)
                throws IOException {
            this(secret, welcomeChannel, receivedAuthChannel, rejectAuth, attemptCounter, null, null, null);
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
            this.rejectAuth = rejectAuth;
            this.attemptCounter = attemptCounter;
            this.attachOk = attachOk;
            this.eventsAfterAttach = eventsAfterAttach;
            this.observedAttachTopic = observedAttachTopic;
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
                            }
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                clientClosed.countDown();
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
