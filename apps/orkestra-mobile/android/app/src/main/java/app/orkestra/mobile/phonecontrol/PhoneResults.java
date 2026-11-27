package app.orkestra.mobile.phonecontrol;

import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * `phoneControl.respond` girdisi (phone-control.md §3.3). Sınırlar burada uygulanır: `text`
 * ≤ 64 KiB, `error` ≤ 2 KiB (UTF-8 bayt), `image.data` ≤ 4 MiB base64.
 */
public final class PhoneResults {
    public static final int MAX_TEXT_BYTES = 64 * 1024;
    public static final int MAX_ERROR_BYTES = 2 * 1024;
    public static final int MAX_IMAGE_BASE64_CHARS = 4 * 1024 * 1024;

    private PhoneResults() {}

    public static JSONObject ok(String id, String text) {
        try {
            return new JSONObject().put("id", id).put("ok", true).put("text", clipUtf8(text, MAX_TEXT_BYTES));
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
    }

    public static JSONObject okWithImage(
            String id, String text, String base64, String mimeType, int width, int height) {
        if (base64 == null || base64.length() > MAX_IMAGE_BASE64_CHARS) {
            return error(id, "Screenshot is too large to send.");
        }
        try {
            JSONObject image = new JSONObject()
                    .put("data", base64)
                    .put("mimeType", mimeType)
                    .put("width", width)
                    .put("height", height);
            return ok(id, text).put("image", image);
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
    }

    public static JSONObject error(String id, String message) {
        try {
            String text = message == null || message.isEmpty() ? "Phone command failed." : message;
            return new JSONObject().put("id", id).put("ok", false).put("error", clipUtf8(text, MAX_ERROR_BYTES));
        } catch (JSONException error) {
            throw new IllegalStateException(error);
        }
    }

    /** UTF-8 bayt sınırına göre kırpar (vekil çiftlerini bölmeden); kırpılınca "…" ekler. */
    public static String clipUtf8(String value, int maxBytes) {
        if (value == null) return "";
        if (value.length() * 3 <= maxBytes) return value;
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        if (bytes.length <= maxBytes) return value;
        int budget = maxBytes - 3; // "…" UTF-8'de 3 bayt.
        int used = 0;
        int end = 0;
        while (end < value.length()) {
            int codePoint = value.codePointAt(end);
            int size = codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
            if (used + size > budget) break;
            used += size;
            end += Character.charCount(codePoint);
        }
        return value.substring(0, end) + "…";
    }
}
