package app.orkestra.mobile.phonecontrol;

import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * `ui_tree` çıktısı: görünür düğümlerin kısa düz metin dökümü. Sınırlar ekran koordinatındadır
 * (çağıran {@link ScreenScale} ile çevirir). Bilgi taşımayan sarmalayıcı düğümler atlanır; çıktı
 * ≤ 64 KiB tutulur. Biçim (satır başına bir düğüm, girinti = derinlik):
 *
 * <pre>[3] EditText "Ara" id=search {editable,focused} [24,180][696,260] c=(360,220)</pre>
 */
public final class UiTreeFormatter {
    private static final int MAX_LABEL_CHARS = 120;
    private static final int MAX_INDENT = 12;

    /** Erişilebilirlik düğümünün Android'den bağımsız kopyası. */
    public static final class UiNode {
        public String className;
        public String text;
        public String description;
        public String viewId;
        public boolean clickable;
        public boolean longClickable;
        public boolean editable;
        public boolean scrollable;
        public boolean checkable;
        public boolean checked;
        public boolean selected;
        public boolean focused;
        public boolean password;
        public boolean enabled = true;
        public int left;
        public int top;
        public int right;
        public int bottom;
        /** Bilgi taşıyan atalar sayısı (girinti). */
        public int depth;
        /** Pencere başlığı satırı (düğüm değil): yalnızca {@link #header} dolu. */
        public String header;
    }

    private UiTreeFormatter() {}

    /** Düğüm listeye girmeye değer mi (metin, açıklama, kimlik ya da etkileşim taşıyor)? */
    public static boolean isInteresting(UiNode node) {
        return notEmpty(node.text)
                || notEmpty(node.description)
                || notEmpty(node.viewId)
                || node.clickable
                || node.longClickable
                || node.editable
                || node.scrollable
                || node.checkable;
    }

    public static String format(String preamble, List<UiNode> nodes, int maxBytes) {
        StringBuilder out = new StringBuilder();
        int used = 0;
        if (preamble != null && !preamble.isEmpty()) {
            out.append(preamble).append('\n');
            used += utf8Length(preamble) + 1;
        }
        int index = 0;
        int written = 0;
        int reserve = 96; // Kırpma notu için yer.
        for (int i = 0; i < nodes.size(); i++) {
            UiNode node = nodes.get(i);
            String line = node.header != null ? "# " + node.header : formatNode(index, node);
            int size = utf8Length(line) + 1;
            if (used + size > maxBytes - reserve) {
                int remaining = 0;
                for (int j = i; j < nodes.size(); j++) if (nodes.get(j).header == null) remaining++;
                out.append("… ").append(remaining).append(" more nodes truncated (output limit).\n");
                break;
            }
            out.append(line).append('\n');
            used += size;
            if (node.header == null) {
                index++;
                written++;
            }
        }
        if (written == 0 && index == 0) out.append("(no visible elements)\n");
        return out.toString();
    }

    public static String formatNode(int index, UiNode node) {
        StringBuilder line = new StringBuilder();
        for (int i = 0; i < Math.min(node.depth, MAX_INDENT); i++) line.append("  ");
        line.append('[').append(index).append("] ").append(shortClass(node.className));
        if (node.password) {
            line.append(" (password)");
        } else if (notEmpty(node.text)) {
            line.append(' ').append(quote(node.text));
        }
        if (notEmpty(node.description) && !node.description.equals(node.text)) {
            line.append(" desc=").append(quote(node.description));
        }
        if (notEmpty(node.viewId)) line.append(" id=").append(shortId(node.viewId));
        String flags = flags(node);
        if (!flags.isEmpty()) line.append(" {").append(flags).append('}');
        line.append(" [").append(node.left).append(',').append(node.top).append("][")
                .append(node.right).append(',').append(node.bottom).append(']');
        line.append(" c=(").append((node.left + node.right) / 2).append(',')
                .append((node.top + node.bottom) / 2).append(')');
        return line.toString();
    }

    static String flags(UiNode node) {
        StringBuilder flags = new StringBuilder();
        if (node.clickable) append(flags, "clickable");
        if (node.longClickable) append(flags, "long-clickable");
        if (node.editable) append(flags, "editable");
        if (node.scrollable) append(flags, "scrollable");
        if (node.checkable) append(flags, node.checked ? "checked" : "unchecked");
        if (node.selected) append(flags, "selected");
        if (node.focused) append(flags, "focused");
        if (!node.enabled) append(flags, "disabled");
        return flags.toString();
    }

    private static void append(StringBuilder flags, String flag) {
        if (flags.length() > 0) flags.append(',');
        flags.append(flag);
    }

    /** "android.widget.Button" → "Button"; boşsa "View". */
    public static String shortClass(String className) {
        if (className == null || className.isEmpty()) return "View";
        int dot = className.lastIndexOf('.');
        String simple = dot >= 0 ? className.substring(dot + 1) : className;
        int dollar = simple.lastIndexOf('$');
        simple = dollar >= 0 ? simple.substring(dollar + 1) : simple;
        return simple.isEmpty() ? "View" : simple;
    }

    /** "com.app:id/send_button" → "send_button". */
    public static String shortId(String viewId) {
        int slash = viewId.indexOf(":id/");
        return slash >= 0 ? viewId.substring(slash + 4) : viewId;
    }

    /** Tek satır, kırpılmış, tırnaklı metin. */
    public static String quote(String value) {
        StringBuilder out = new StringBuilder(Math.min(value.length(), MAX_LABEL_CHARS) + 2);
        out.append('"');
        int count = 0;
        boolean clipped = false;
        for (int i = 0; i < value.length(); i++) {
            if (count >= MAX_LABEL_CHARS) {
                clipped = true;
                break;
            }
            char c = value.charAt(i);
            if (c == '\n' || c == '\r' || c == '\t') {
                out.append(' ');
            } else if (c == '"') {
                out.append("\\\"");
            } else if (Character.isISOControl(c)) {
                continue;
            } else {
                out.append(c);
            }
            count++;
        }
        if (clipped) out.append('…');
        out.append('"');
        return out.toString();
    }

    private static boolean notEmpty(String value) {
        return value != null && !value.trim().isEmpty();
    }

    private static int utf8Length(String value) {
        return value.getBytes(StandardCharsets.UTF_8).length;
    }
}
