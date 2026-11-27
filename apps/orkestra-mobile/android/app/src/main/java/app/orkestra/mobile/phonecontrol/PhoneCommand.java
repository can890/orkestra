package app.orkestra.mobile.phonecontrol;

import java.util.regex.Pattern;
import org.json.JSONObject;

/**
 * `phoneControl.commands` olayından ayrıştırılmış, doğrulanmış komut (phone-control.md §3.1, §4).
 * Girdi masaüstündeki ajandan gelir; her alan savunmacı biçimde denetlenir, süreler aralığa
 * sıkıştırılır. Android'e bağımlı değildir (JVM'de test edilir).
 */
public final class PhoneCommand {
    public static final String SCREENSHOT = "screenshot";
    public static final String UI_TREE = "ui_tree";
    public static final String TAP = "tap";
    public static final String LONG_PRESS = "long_press";
    public static final String SWIPE = "swipe";
    public static final String TYPE_TEXT = "type_text";
    public static final String PRESS = "press";
    public static final String OPEN_APP = "open_app";
    public static final String LIST_APPS = "list_apps";

    public static final int MAX_TEXT_CHARS = 2000;
    public static final int MAX_ID_CHARS = 128;
    private static final int MAX_NAME_CHARS = 100;
    private static final int MAX_COORDINATE = 100_000;
    private static final Pattern PACKAGE = Pattern.compile("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+");

    /** Geçersiz komut; {@link #id} biliniyorsa hata yanıtı bu kimlikle gönderilir. */
    public static final class InvalidCommandException extends Exception {
        public final String id;

        InvalidCommandException(String id, String message) {
            super(message);
            this.id = id;
        }
    }

    public final String id;
    public final String tool;
    public final int x;
    public final int y;
    public final int toX;
    public final int toY;
    public final int durationMs;
    public final String text;
    public final boolean replace;
    public final String key;
    public final String packageName;
    public final String name;
    public final String query;

    private PhoneCommand(Builder b) {
        this.id = b.id;
        this.tool = b.tool;
        this.x = b.x;
        this.y = b.y;
        this.toX = b.toX;
        this.toY = b.toY;
        this.durationMs = b.durationMs;
        this.text = b.text;
        this.replace = b.replace;
        this.key = b.key;
        this.packageName = b.packageName;
        this.name = b.name;
        this.query = b.query;
    }

    private static final class Builder {
        String id;
        String tool;
        int x;
        int y;
        int toX;
        int toY;
        int durationMs;
        String text;
        boolean replace;
        String key;
        String packageName;
        String name;
        String query;
    }

    /** Olaydaki komut kimliği (yanıt için); yoksa ya da geçersizse {@code null}. */
    public static String commandId(JSONObject event) {
        if (event == null) return null;
        Object raw = event.opt("id");
        if (!(raw instanceof String)) return null;
        String id = (String) raw;
        return id.isEmpty() || id.length() > MAX_ID_CHARS ? null : id;
    }

    public static PhoneCommand parse(JSONObject event) throws InvalidCommandException {
        String id = commandId(event);
        if (id == null) throw new InvalidCommandException(null, "Command id is missing.");
        if (!"command".equals(event.optString("type"))) {
            throw new InvalidCommandException(id, "Unsupported event type.");
        }
        Object rawTool = event.opt("tool");
        if (!(rawTool instanceof String)) throw new InvalidCommandException(id, "Tool name is missing.");
        Object rawArgs = event.opt("args");
        JSONObject args = rawArgs instanceof JSONObject ? (JSONObject) rawArgs : new JSONObject();
        Builder b = new Builder();
        b.id = id;
        b.tool = (String) rawTool;
        switch (b.tool) {
            case SCREENSHOT:
            case UI_TREE:
                break;
            case TAP:
                b.x = coordinate(id, args, "x");
                b.y = coordinate(id, args, "y");
                break;
            case LONG_PRESS:
                b.x = coordinate(id, args, "x");
                b.y = coordinate(id, args, "y");
                b.durationMs = duration(id, args, 600, 300, 3000);
                break;
            case SWIPE:
                b.x = coordinate(id, args, "from_x");
                b.y = coordinate(id, args, "from_y");
                b.toX = coordinate(id, args, "to_x");
                b.toY = coordinate(id, args, "to_y");
                b.durationMs = duration(id, args, 300, 50, 3000);
                break;
            case TYPE_TEXT: {
                Object rawText = args.opt("text");
                if (!(rawText instanceof String)) throw new InvalidCommandException(id, "`text` must be a string.");
                String text = (String) rawText;
                if (text.length() > MAX_TEXT_CHARS) {
                    throw new InvalidCommandException(id, "`text` is longer than " + MAX_TEXT_CHARS + " characters.");
                }
                b.replace = optBoolean(id, args, "replace", false);
                if (text.isEmpty() && !b.replace) {
                    throw new InvalidCommandException(id, "`text` is empty.");
                }
                b.text = text;
                break;
            }
            case PRESS: {
                Object rawKey = args.opt("key");
                String key = rawKey instanceof String ? (String) rawKey : "";
                if (!isKnownKey(key)) {
                    throw new InvalidCommandException(id,
                            "`key` must be one of back, home, recents, notifications, quick_settings, enter, lock_screen.");
                }
                b.key = key;
                break;
            }
            case OPEN_APP: {
                String pkg = optTrimmed(args, "package");
                String name = optTrimmed(args, "name");
                if (pkg == null && name == null) {
                    throw new InvalidCommandException(id, "Give `package` or `name`.");
                }
                if (pkg != null && (pkg.length() > 255 || !PACKAGE.matcher(pkg).matches())) {
                    throw new InvalidCommandException(id, "`package` is not a valid Android package name.");
                }
                if (name != null && name.length() > MAX_NAME_CHARS) {
                    throw new InvalidCommandException(id, "`name` is too long.");
                }
                b.packageName = pkg;
                b.name = name;
                break;
            }
            case LIST_APPS: {
                String query = optTrimmed(args, "query");
                if (query != null && query.length() > MAX_NAME_CHARS) {
                    throw new InvalidCommandException(id, "`query` is too long.");
                }
                b.query = query;
                break;
            }
            default:
                throw new InvalidCommandException(id, "Unknown phone tool: " + clip(b.tool, 40));
        }
        return new PhoneCommand(b);
    }

    static boolean isKnownKey(String key) {
        switch (key) {
            case "back":
            case "home":
            case "recents":
            case "notifications":
            case "quick_settings":
            case "enter":
            case "lock_screen":
                return true;
            default:
                return false;
        }
    }

    /** Ekran ön planı/kilit gerektirmeyen komutlar. */
    public boolean needsUnlockedScreen() {
        return !LIST_APPS.equals(tool);
    }

    /** Kalıcı bildirimdeki kısa Türkçe özet. Yazılan metni ASLA içermez. */
    public String summary() {
        switch (tool) {
            case SCREENSHOT:
                return "ekran görüntüsü";
            case UI_TREE:
                return "ekran öğelerini okuma";
            case TAP:
                return "dokunma (" + x + ", " + y + ")";
            case LONG_PRESS:
                return "uzun basma (" + x + ", " + y + ")";
            case SWIPE:
                return "kaydırma (" + x + ", " + y + ") → (" + toX + ", " + toY + ")";
            case TYPE_TEXT:
                return text.isEmpty() ? "alanı temizleme" : "yazı yazma (" + text.length() + " karakter)";
            case PRESS:
                return "tuş: " + keyLabel(key);
            case OPEN_APP:
                return "uygulama açma: " + clip(packageName != null ? packageName : name, 40);
            case LIST_APPS:
                return "uygulama listesi";
            default:
                return tool;
        }
    }

    static String keyLabel(String key) {
        switch (key) {
            case "back":
                return "geri";
            case "home":
                return "ana ekran";
            case "recents":
                return "son uygulamalar";
            case "notifications":
                return "bildirimler";
            case "quick_settings":
                return "hızlı ayarlar";
            case "enter":
                return "enter";
            case "lock_screen":
                return "ekranı kilitle";
            default:
                return key;
        }
    }

    private static int coordinate(String id, JSONObject args, String field) throws InvalidCommandException {
        Object raw = args.opt(field);
        if (!(raw instanceof Number)) throw new InvalidCommandException(id, "`" + field + "` must be a number.");
        double value = ((Number) raw).doubleValue();
        if (Double.isNaN(value) || Double.isInfinite(value) || value < 0 || value > MAX_COORDINATE) {
            throw new InvalidCommandException(id, "`" + field + "` is out of range.");
        }
        return (int) Math.round(value);
    }

    private static int duration(String id, JSONObject args, int fallback, int min, int max)
            throws InvalidCommandException {
        Object raw = args.opt("duration_ms");
        if (raw == null || raw == JSONObject.NULL) return fallback;
        if (!(raw instanceof Number)) throw new InvalidCommandException(id, "`duration_ms` must be a number.");
        double value = ((Number) raw).doubleValue();
        if (Double.isNaN(value) || Double.isInfinite(value)) return fallback;
        return (int) Math.max(min, Math.min(max, Math.round(value)));
    }

    private static boolean optBoolean(String id, JSONObject args, String field, boolean fallback)
            throws InvalidCommandException {
        Object raw = args.opt(field);
        if (raw == null || raw == JSONObject.NULL) return fallback;
        if (!(raw instanceof Boolean)) throw new InvalidCommandException(id, "`" + field + "` must be true or false.");
        return (Boolean) raw;
    }

    private static String optTrimmed(JSONObject args, String field) {
        Object raw = args.opt(field);
        if (!(raw instanceof String)) return null;
        String value = ((String) raw).trim();
        return value.isEmpty() ? null : value;
    }

    static String clip(String value, int max) {
        if (value == null) return "";
        return value.length() <= max ? value : value.substring(0, Math.max(0, max - 1)) + "…";
    }
}
