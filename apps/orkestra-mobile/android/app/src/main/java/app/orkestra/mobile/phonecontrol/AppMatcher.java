package app.orkestra.mobile.phonecontrol;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Başlatıcı etiketine göre uygulama eşleme (`open_app name`, `list_apps query`). Büyük/küçük harf
 * ve aksan duyarsızdır ("ayarlar" = "Ayarlar", "galeri" = "Galeri", "whatsapp" = "WhatsApp").
 */
public final class AppMatcher {
    /** Başlatıcıda görünen uygulama. */
    public static final class App {
        public final String label;
        public final String packageName;

        public App(String label, String packageName) {
            this.label = label == null ? "" : label;
            this.packageName = packageName == null ? "" : packageName;
        }

        @Override
        public String toString() {
            return label + " (" + packageName + ")";
        }
    }

    /** Eşleme sonucu: {@link #match} kesin/tek eşleşme, yoksa {@link #candidates} en yakın adaylar. */
    public static final class Result {
        public final App match;
        public final List<App> candidates;

        Result(App match, List<App> candidates) {
            this.match = match;
            this.candidates = candidates;
        }
    }

    private static final int MAX_CANDIDATES = 5;

    private AppMatcher() {}

    /** Küçük harf, aksansız, Türkçe ı/İ sadeleştirilmiş, fazla boşluksuz biçim. */
    public static String normalize(String value) {
        if (value == null) return "";
        String lower = value.replace('İ', 'i').replace('I', 'i').replace('ı', 'i').toLowerCase(Locale.ROOT);
        String decomposed = Normalizer.normalize(lower, Normalizer.Form.NFD).replaceAll("\\p{M}+", "");
        StringBuilder out = new StringBuilder(decomposed.length());
        boolean space = false;
        for (int i = 0; i < decomposed.length(); i++) {
            char c = decomposed.charAt(i);
            if (Character.isLetterOrDigit(c)) {
                if (space && out.length() > 0) out.append(' ');
                out.append(c);
                space = false;
            } else {
                space = true;
            }
        }
        return out.toString();
    }

    /** 0–100 arası benzerlik puanı; 0 ilgisiz. */
    static int score(String query, String label) {
        if (query.isEmpty() || label.isEmpty()) return 0;
        if (label.equals(query)) return 100;
        String compactQuery = query.replace(" ", "");
        String compactLabel = label.replace(" ", "");
        if (compactLabel.equals(compactQuery)) return 95;
        if (label.startsWith(query)) return 80;
        if ((" " + label).contains(" " + query)) return 70;
        if (compactLabel.contains(compactQuery)) return 60;
        int distance = levenshtein(compactQuery, compactLabel);
        int longest = Math.max(compactQuery.length(), compactLabel.length());
        int similarity = 100 - (distance * 100 / Math.max(1, longest));
        return similarity >= 50 ? similarity / 2 : 0;
    }

    /**
     * Ada göre bul: tam (normalize) eşleşme ya da tek açık kazanan (önek/içerir) varsa {@code match};
     * yoksa en yakın en çok 5 aday.
     */
    public static Result find(String name, List<App> apps) {
        String query = normalize(name);
        List<Scored> scored = new ArrayList<>();
        for (App app : apps) {
            int value = Math.max(score(query, normalize(app.label)), score(query, normalize(app.packageName)) - 10);
            scored.add(new Scored(app, value));
        }
        Collections.sort(scored, (a, b) -> {
            if (a.score != b.score) return b.score - a.score;
            return a.app.label.compareToIgnoreCase(b.app.label);
        });
        List<App> candidates = new ArrayList<>();
        for (Scored item : scored) {
            if (item.score <= 0 || candidates.size() >= MAX_CANDIDATES) break;
            candidates.add(item.app);
        }
        if (!scored.isEmpty()) {
            Scored best = scored.get(0);
            boolean unique = scored.size() == 1 || scored.get(1).score < best.score;
            if (best.score >= 95 || (best.score >= 60 && unique)) return new Result(best.app, candidates);
        }
        return new Result(null, candidates);
    }

    /** `list_apps`: sorgu varsa yalnızca etiketi ya da paketi sorguyu içerenler; etikete göre sıralı. */
    public static List<App> filter(String query, List<App> apps, int limit) {
        String q = normalize(query);
        List<App> out = new ArrayList<>();
        for (App app : apps) {
            if (q.isEmpty()
                    || normalize(app.label).contains(q)
                    || app.packageName.toLowerCase(Locale.ROOT).contains(q.replace(" ", ""))) {
                out.add(app);
            }
        }
        Collections.sort(out, (a, b) -> normalize(a.label).compareTo(normalize(b.label)));
        return out.size() > limit ? new ArrayList<>(out.subList(0, limit)) : out;
    }

    static int levenshtein(String a, String b) {
        int[] previous = new int[b.length() + 1];
        int[] current = new int[b.length() + 1];
        for (int j = 0; j <= b.length(); j++) previous[j] = j;
        for (int i = 1; i <= a.length(); i++) {
            current[0] = i;
            for (int j = 1; j <= b.length(); j++) {
                int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1;
                current[j] = Math.min(Math.min(current[j - 1] + 1, previous[j] + 1), previous[j - 1] + cost);
            }
            int[] swap = previous;
            previous = current;
            current = swap;
        }
        return previous[b.length()];
    }

    private static final class Scored {
        final App app;
        final int score;

        Scored(App app, int score) {
            this.app = app;
            this.score = score;
        }
    }
}
