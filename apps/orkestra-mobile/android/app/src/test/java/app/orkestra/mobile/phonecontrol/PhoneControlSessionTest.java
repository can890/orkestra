package app.orkestra.mobile.phonecontrol;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;

/** Telefon kontrolünün wire mantığı (phone-control.md §3), sahte wire ve servisle. */
public class PhoneControlSessionTest {
    private final List<JSONObject> sent = new ArrayList<>();
    private final List<String> states = new ArrayList<>();
    private final List<JSONObject> executed = new ArrayList<>();
    private boolean enabled = true;
    private int ids = 0;
    private PhoneControlSession session;

    @Before
    public void setUp() {
        session = new PhoneControlSession(new PhoneControlSession.Wire() {
            @Override
            public void send(JSONObject message) {
                sent.add(message);
            }

            @Override
            public String nextId() {
                return "t" + (++ids);
            }
        }, new PhoneControlSession.Host() {
            @Override
            public boolean enabled() {
                return enabled;
            }

            @Override
            public JSONObject hello(boolean on) {
                try {
                    return new JSONObject().put("enabled", on).put("accessibility", true);
                } catch (Exception error) {
                    throw new IllegalStateException(error);
                }
            }

            @Override
            public void execute(JSONObject event, PhoneControlSession.Responder responder) {
                executed.add(event);
                responder.respond(PhoneResults.ok(event.optString("id"), "done"));
            }

            @Override
            public void onState(String state) {
                states.add(state);
            }
        });
    }

    private JSONObject last() {
        return sent.get(sent.size() - 1);
    }

    private static JSONObject result(String id, boolean ok, JSONObject value) throws Exception {
        JSONObject message = new JSONObject().put("kind", "result").put("id", id).put("ok", ok);
        if (value != null) message.put("value", value);
        return message;
    }

    private static JSONObject commandUpdate(String topic, String id) throws Exception {
        JSONObject event = new JSONObject().put("type", "command").put("id", id).put("tool", "tap")
                .put("args", new JSONObject().put("x", 1).put("y", 2));
        return new JSONObject().put("kind", "update").put("topic", topic)
                .put("update", new JSONObject().put("delta", new JSONObject().put("event", event)));
    }

    @Test
    public void enabledSyncAttachesAndSaysHello() throws Exception {
        session.sync();
        assertEquals(2, sent.size());
        JSONObject attach = sent.get(0);
        assertEquals("attach", attach.getString("kind"));
        assertEquals(PhoneControlSession.TOPIC, attach.getString("topic"));
        JSONObject hello = sent.get(1);
        assertEquals("call", hello.getString("kind"));
        assertEquals(PhoneControlSession.HELLO_PATH, hello.getString("path"));
        assertTrue(hello.getJSONObject("input").getBoolean("enabled"));
        assertEquals(PhoneControlSession.STATE_PENDING, session.state());
        assertTrue(session.isAttached());

        assertTrue(session.handle(result(attach.getString("id"), true, null)));
        assertTrue(session.handle(result(hello.getString("id"), true, new JSONObject().put("accepted", true))));
        assertEquals(PhoneControlSession.STATE_ACTIVE, session.state());
    }

    @Test
    public void oldDesktopOnlyMarksUnsupported() throws Exception {
        session.sync();
        String attachId = sent.get(0).getString("id");
        assertTrue(session.handle(result(attachId, false, null)));
        assertEquals(PhoneControlSession.STATE_UNSUPPORTED, session.state());
        assertFalse(session.isAttached());
        int before = sent.size();
        session.sync();
        assertEquals("unsupported sessions stay quiet", before, sent.size());
    }

    @Test
    public void commandsAreExecutedAndAnswered() throws Exception {
        session.sync();
        assertTrue(session.handle(commandUpdate(PhoneControlSession.TOPIC, "cmd-1")));
        assertEquals(1, executed.size());
        JSONObject respond = last();
        assertEquals(PhoneControlSession.RESPOND_PATH, respond.getString("path"));
        assertEquals("cmd-1", respond.getJSONObject("input").getString("id"));
        assertTrue(respond.getJSONObject("input").getBoolean("ok"));
    }

    @Test
    public void foreignMessagesAreLeftToHostLink() throws Exception {
        session.sync();
        assertFalse(session.handle(commandUpdate("agentActivity.events", "x")));
        assertFalse(session.handle(result("n99", true, null)));
        assertFalse(session.handle(new JSONObject().put("kind", "topic-gap").put("topic", "agentActivity.events")));
        assertTrue(executed.isEmpty());
    }

    @Test
    public void disablingDetachesAndSaysGoodbye() throws Exception {
        session.sync();
        enabled = false;
        session.sync();
        JSONObject detach = sent.get(2);
        assertEquals("detach", detach.getString("kind"));
        assertEquals(PhoneControlSession.TOPIC, detach.getString("topic"));
        JSONObject hello = sent.get(3);
        assertFalse(hello.getJSONObject("input").getBoolean("enabled"));
        assertEquals(PhoneControlSession.STATE_OFF, session.state());
        assertTrue(session.handle(commandUpdate(PhoneControlSession.TOPIC, "late")));
        assertTrue("commands after detach are ignored", executed.isEmpty());
    }

    @Test
    public void closedSessionsDoNotAnswer() throws Exception {
        session.sync();
        int before = sent.size();
        session.close();
        session.handle(commandUpdate(PhoneControlSession.TOPIC, "cmd-2"));
        assertEquals(before, sent.size());
    }

    @Test
    public void serverDroppingTheTopicResetsTheSubscription() throws Exception {
        session.sync();
        assertTrue(session.handle(new JSONObject().put("kind", "topic-error")
                .put("topic", PhoneControlSession.TOPIC).put("retrying", false)));
        assertFalse(session.isAttached());
        session.sync();
        assertEquals("attach", sent.get(2).getString("kind"));
    }
}
