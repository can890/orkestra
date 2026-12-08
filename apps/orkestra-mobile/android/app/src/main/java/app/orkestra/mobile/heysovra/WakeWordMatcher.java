package app.orkestra.mobile.heysovra;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Türkçe fonetik "Hey Sovra" uyanma sözcüğü eşleştirici.
 * Konuşma tanıma çıktısındaki yaygın telaffuz / yazım kaymalarını ("hey sonra", "ey sofra",
 * "hey sorva" vb.) yakalar, tek nefeste devam eden komutu temiz biçimde çıkarır ve sıradan
 * cümle içi ifadelerde yanlış pozitifleri engeller.
 */
public final class WakeWordMatcher {
    private static final Locale TR = new Locale("tr", "TR");

    private static final Set<String> WAKE_PREFIXES = new HashSet<>(Arrays.asList(
            "hey", "ey", "he", "hay", "hei", "hee", "merhaba", "selam", "alo"));

    /** "Sovra" kelimesinin bilinen Türkçe STT fonetik karşılıkları (ASCII katlanmış). */
    private static final Set<String> SOVRA_VARIANTS = new HashSet<>(Arrays.asList(
            "sovra", "sonra", "sofra", "sorva", "savra", "sora", "sobra", "sevra",
            "sovre", "sopra", "sovro", "sovri", "sohra", "suvra", "zovra", "sabra",
            "sova", "sovran", "sovray", "sofraya", "sovraya"));

    /** Kısa başlangıç dolgu sözcükleri (örn. "ya hey sovra", "şey hey sovra"). */
    private static final Set<String> LEAD_IN_FILLERS = new HashSet<>(Arrays.asList(
            "ya", "yahu", "sey", "ee", "eee", "aa", "aaa", "hmm", "hm", "bi", "bir",
            "tamam", "peki", "simdi", "bak", "dinle", "lutfen"));

    /** "sonra/sofra" varyantından sonra cümle devamı olmayan ya da farklı anlam taşıyan bağlamlar. */
    private static final Set<String> AMBIGUOUS_SOVRA_TOKENS = new HashSet<>(Arrays.asList(
            "sonra", "sofra", "sora", "sofraya"));

    /** Tek başına uyanma sözcüğü olamayacak, ön ek + kısa gürültü koruması için uzunluk sınırları. */
    private static final int MAX_PREFIX_LEAD_WORDS = 2;

    public static final class MatchResult {
        public final boolean matched;
        public final String matchedPhrase;
        public final String commandText;

        private MatchResult(boolean matched, String matchedPhrase, String commandText) {
            this.matched = matched;
            this.matchedPhrase = matchedPhrase;
            this.commandText = commandText;
        }

        public static MatchResult noMatch() {
            return new MatchResult(false, "", "");
        }

        public static MatchResult matched(String phrase, String commandText) {
            return new MatchResult(true, phrase == null ? "" : phrase, commandText == null ? "" : commandText);
        }
    }

    private static final class Token {
        final String raw;
        final String norm;
        final int start;
        final int end;

        Token(String raw, String norm, int start, int end) {
            this.raw = raw;
            this.norm = norm;
            this.start = start;
            this.end = end;
        }
    }

    private WakeWordMatcher() {}

    public static MatchResult match(String transcript) {
        if (transcript == null) return MatchResult.noMatch();
        String trimmed = transcript.trim();
        if (trimmed.isEmpty()) return MatchResult.noMatch();

        List<Token> tokens = tokenize(trimmed);
        if (tokens.size() < 2) {
            // Tek kelime "heysovra" gibi bitişik gelmişse yakala.
            if (tokens.size() == 1 && isJoinedWakeToken(tokens.get(0).norm)) {
                return MatchResult.matched(tokens.get(0).raw, "");
            }
            return MatchResult.noMatch();
        }

        // Bitişik "heysovra ..." durumu (ilk token içinde).
        if (isJoinedWakeToken(tokens.get(0).norm)) {
            String phrase = tokens.get(0).raw;
            String command = extractCommandAfter(trimmed, tokens.get(0).end);
            return MatchResult.matched(phrase, command);
        }

        // Yalnızca cümle başında (en fazla 2 kısa dolgu sözcüğünden sonra) ya da cümle ayracı sonrası eşle.
        for (int i = 0; i + 1 < tokens.size(); i++) {
            if (!isAllowedStartPosition(trimmed, tokens, i)) {
                continue;
            }
            Token first = tokens.get(i);
            Token second = tokens.get(i + 1);

            if (!WAKE_PREFIXES.contains(first.norm)) continue;
            if (!isSovraToken(second.norm)) continue;

            // Belirsiz "sonra / sofra" varyantlarında ekstra yanlış pozitif koruması:
            // "merhaba sonra" / "selam sofra" gibi anlamsız selamlaşmaları reddet;
            // yalnızca "hey / ey / he / hay" ön ekleriyle kabul et.
            if (AMBIGUOUS_SOVRA_TOKENS.contains(second.norm) && isGreetingPrefix(first.norm)) {
                continue;
            }
            // "he sonra görüşürüz" gibi "he" + "sonra" + gündelik konuşma cümlesini koru:
            // "he" tek başına yalnızca doğrudan "sovra" veya yakın varyantlarıyla güvenli.
            if ("he".equals(first.norm) && "sonra".equals(second.norm)) {
                continue;
            }

            String matchedPhrase = trimmed.substring(first.start, second.end);
            String command = extractCommandAfter(trimmed, second.end);
            return MatchResult.matched(matchedPhrase, command);
        }

        return MatchResult.noMatch();
    }

    private static boolean isGreetingPrefix(String norm) {
        return "merhaba".equals(norm) || "selam".equals(norm) || "alo".equals(norm);
    }

    private static boolean isAllowedStartPosition(String raw, List<Token> tokens, int index) {
        if (index == 0) return true;
        // Cümle sonu noktalama sonrası yeni hitap (ör. "Tamam. Hey Sovra, ...")
        Token prev = tokens.get(index - 1);
        Token curr = tokens.get(index);
        String between = raw.substring(prev.end, curr.start);
        if (between.indexOf('.') >= 0 || between.indexOf('!') >= 0 || between.indexOf('?') >= 0) {
            return true;
        }
        if (index > MAX_PREFIX_LEAD_WORDS) return false;
        for (int k = 0; k < index; k++) {
            if (!LEAD_IN_FILLERS.contains(tokens.get(k).norm)) {
                return false;
            }
        }
        return true;
    }

    private static boolean isJoinedWakeToken(String norm) {
        return "heysovra".equals(norm)
                || "eysovra".equals(norm)
                || "heysonra".equals(norm)
                || "heysofra".equals(norm)
                || "heysorva".equals(norm)
                || "haysovra".equals(norm);
    }

    static boolean isSovraToken(String norm) {
        if (norm == null || norm.length() < 4 || norm.length() > 8) return false;
        if (SOVRA_VARIANTS.contains(norm)) return true;
        // Fonetik yakınlık: 's' veya 'z' ile başlayıp 'r' içeren ve "sovra" ile mesafesi <= 1 olan 4-6 harfli sözcük.
        char first = norm.charAt(0);
        if (first != 's' && first != 'z') return false;
        if (norm.indexOf('r') < 0) return false;
        return levenshtein(norm, "sovra") <= 1;
    }

    private static String extractCommandAfter(String raw, int endIndex) {
        if (endIndex >= raw.length()) return "";
        int pos = endIndex;
        while (pos < raw.length()) {
            char c = raw.charAt(pos);
            if (Character.isWhitespace(c)
                    || c == ','
                    || c == ':'
                    || c == ';'
                    || c == '-'
                    || c == '–'
                    || c == '—'
                    || c == '.'
                    || c == '!'
                    || c == '?') {
                pos++;
            } else {
                break;
            }
        }
        return raw.substring(pos).trim();
    }

    private static List<Token> tokenize(String text) {
        List<Token> out = new ArrayList<>();
        int n = text.length();
        int i = 0;
        while (i < n) {
            while (i < n && !Character.isLetterOrDigit(text.charAt(i))) i++;
            if (i >= n) break;
            int start = i;
            while (i < n && Character.isLetterOrDigit(text.charAt(i))) i++;
            String raw = text.substring(start, i);
            String norm = normalizeToken(raw);
            if (!norm.isEmpty()) {
                out.add(new Token(raw, norm, start, i));
            }
        }
        return out;
    }

    /** Türkçe harfleri tutarlı ASCII biçimine katlar. */
    static String normalizeToken(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String lower = raw.toLowerCase(TR);
        StringBuilder sb = new StringBuilder(lower.length());
        for (int i = 0; i < lower.length(); i++) {
            char c = lower.charAt(i);
            switch (c) {
                case 'ç':
                    sb.append('c');
                    break;
                case 'ğ':
                    sb.append('g');
                    break;
                case 'ı':
                case 'i':
                    sb.append('i');
                    break;
                case 'ö':
                    sb.append('o');
                    break;
                case 'ş':
                    sb.append('s');
                    break;
                case 'ü':
                    sb.append('u');
                    break;
                default:
                    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
                        sb.append(c);
                    } else {
                        String decomposed = Normalizer.normalize(String.valueOf(c), Normalizer.Form.NFD);
                        for (int j = 0; j < decomposed.length(); j++) {
                            char dc = decomposed.charAt(j);
                            if ((dc >= 'a' && dc <= 'z') || (dc >= '0' && dc <= '9')) {
                                sb.append(dc);
                            }
                        }
                    }
                    break;
            }
        }
        return sb.toString();
    }

    static int levenshtein(String a, String b) {
        int la = a.length();
        int lb = b.length();
        int[] prev = new int[lb + 1];
        int[] curr = new int[lb + 1];
        for (int j = 0; j <= lb; j++) prev[j] = j;
        for (int i = 1; i <= la; i++) {
            curr[0] = i;
            char ca = a.charAt(i - 1);
            for (int j = 1; j <= lb; j++) {
                int cost = ca == b.charAt(j - 1) ? 0 : 1;
                curr[j] = Math.min(Math.min(curr[j - 1] + 1, prev[j] + 1), prev[j - 1] + cost);
            }
            int[] tmp = prev;
            prev = curr;
            curr = tmp;
        }
        return prev[lb];
    }
}
