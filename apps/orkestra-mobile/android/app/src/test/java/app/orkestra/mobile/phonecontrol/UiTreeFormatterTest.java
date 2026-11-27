package app.orkestra.mobile.phonecontrol;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;

public class UiTreeFormatterTest {
    private static UiTreeFormatter.UiNode button(String text) {
        UiTreeFormatter.UiNode node = new UiTreeFormatter.UiNode();
        node.className = "android.widget.Button";
        node.text = text;
        node.viewId = "com.example:id/send";
        node.clickable = true;
        node.left = 100;
        node.top = 200;
        node.right = 300;
        node.bottom = 260;
        return node;
    }

    @Test
    public void formatsNodeWithFlagsBoundsAndCenter() {
        String line = UiTreeFormatter.formatNode(0, button("Gönder"));
        assertTrue(line, line.startsWith("[0] Button"));
        assertTrue(line, line.contains("Gönder"));
        assertTrue(line, line.contains("id=send"));
        assertTrue(line, line.contains("{clickable}"));
        assertTrue(line, line.contains("[100,200][300,260]"));
        assertTrue(line, line.endsWith("c=(200,230)"));
    }

    @Test
    public void passwordFieldsNeverShowTheirText() {
        UiTreeFormatter.UiNode field = button("hunter2");
        field.className = "android.widget.EditText";
        field.password = true;
        field.editable = true;
        String line = UiTreeFormatter.formatNode(3, field);
        assertTrue(line, line.contains("(password)"));
        assertFalse(line, line.contains("hunter2"));
    }

    @Test
    public void plainLayoutsAreNotInteresting() {
        UiTreeFormatter.UiNode layout = new UiTreeFormatter.UiNode();
        layout.className = "android.widget.FrameLayout";
        assertFalse(UiTreeFormatter.isInteresting(layout));
        assertTrue(UiTreeFormatter.isInteresting(button("Tamam")));
    }

    @Test
    public void headersAreNotCountedAsNodes() {
        UiTreeFormatter.UiNode header = new UiTreeFormatter.UiNode();
        header.header = "window com.whatsapp";
        List<UiTreeFormatter.UiNode> nodes = new ArrayList<>();
        nodes.add(header);
        nodes.add(button("A"));
        nodes.add(button("B"));
        String text = UiTreeFormatter.format("Foreground app: com.whatsapp", nodes, 64 * 1024);
        assertTrue(text, text.startsWith("Foreground app: com.whatsapp\n# window com.whatsapp\n"));
        assertTrue(text, text.contains("[0] Button"));
        assertTrue(text, text.contains("[1] Button"));
    }

    @Test
    public void emptyScreenSaysSo() {
        String text = UiTreeFormatter.format(null, Collections.emptyList(), 1024);
        assertEquals("(no visible elements)\n", text);
    }

    @Test
    public void respectsTheByteLimit() {
        List<UiTreeFormatter.UiNode> nodes = new ArrayList<>();
        for (int i = 0; i < 2000; i++) nodes.add(button("Öğe " + i));
        int limit = 4 * 1024;
        String text = UiTreeFormatter.format("pre", nodes, limit);
        assertTrue(text.getBytes(StandardCharsets.UTF_8).length <= limit);
        assertTrue(text, text.contains("more nodes truncated"));
    }

    @Test
    public void resultsAreClippedToProtocolLimits() throws Exception {
        StringBuilder huge = new StringBuilder();
        for (int i = 0; i < 40_000; i++) huge.append("ğ");
        JSONObject ok = PhoneResults.ok("id", huge.toString());
        assertTrue(ok.getString("text").getBytes(StandardCharsets.UTF_8).length <= PhoneResults.MAX_TEXT_BYTES);
        JSONObject error = PhoneResults.error("id", huge.toString());
        assertFalse(error.getBoolean("ok"));
        assertTrue(error.getString("error").getBytes(StandardCharsets.UTF_8).length <= PhoneResults.MAX_ERROR_BYTES);
        assertEquals("Phone command failed.", PhoneResults.error("id", "").getString("error"));
        JSONObject image = PhoneResults.okWithImage("id", "shot", "QUJD", "image/jpeg", 720, 1600);
        assertEquals(720, image.getJSONObject("image").getInt("width"));
        assertFalse(PhoneResults.okWithImage("id", "shot", null, "image/jpeg", 1, 1).getBoolean("ok"));
    }
}
