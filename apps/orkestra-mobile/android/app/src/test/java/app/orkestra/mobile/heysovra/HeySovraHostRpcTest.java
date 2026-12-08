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
import java.util.Collections;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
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

    /** En küçük RFC 6455 şifreli el sıkışma test sunucusu. */
    private static final class MockHandshakeServer implements AutoCloseable {
        private final ServerSocket serverSocket;
        private final Thread thread;
        private final CountDownLatch clientClosed = new CountDownLatch(1);
        private volatile boolean stopped = false;

        MockHandshakeServer(byte[] secret, String welcomeChannel, AtomicReference<String> receivedAuthChannel)
                throws IOException {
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

                JSONObject welcome = new JSONObject()
                        .put("t", "welcome")
                        .put("v", 1)
                        .put("hostName", "Test Mac");
                if (welcomeChannel != null && !welcomeChannel.isEmpty()) {
                    welcome.put("channel", welcomeChannel);
                }
                writeServerFrame(out, 0x2, serverSealer.seal(welcome.toString().getBytes(StandardCharsets.UTF_8)));

                // İstemci kapatana kadar bekle.
                while (!stopped) {
                    Frame next = readClientFrame(in);
                    if (next.opcode == 0x8) {
                        break;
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
