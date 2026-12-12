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

    private static final Set<String> CLOSE_LEADING_SINGLE_WRAPPERS = new HashSet<>(Arrays.asList(
            "tamam", "tamamdir", "peki", "oldu", "olur", "tesekkurler", "tesekkur",
            "sagol", "sagolasin", "eyvallah", "super", "harika", "hadi", "haydi",
            "artik", "simdilik", "lutfen", "ya", "yahu", "kanka", "dostum",
            "sovra", "sovram", "ok", "okay", "thanks"));

    private static final Set<String> CLOSE_LEADING_DOUBLE_WRAPPERS = new HashSet<>(Arrays.asList(
            "sag ol", "cok tesekkur", "cok tesekkurler", "tesekkur ederim", "tesekkur ediyorum",
            "eline saglik", "elinize saglik", "thank you", "hey sovra", "ey sovra",
            "he sovra", "merhaba sovra", "selam sovra"));

    private static final Set<String> CLOSE_TRAILING_SINGLE_WRAPPERS = new HashSet<>(Arrays.asList(
            "lutfen", "artik", "simdilik", "tamam", "peki", "tesekkurler", "tesekkur",
            "sagol", "eyvallah", "kanka", "dostum", "sovra", "sovram", "ya", "yahu",
            "please", "thanks"));

    private static final Set<String> CLOSE_TRAILING_DOUBLE_WRAPPERS = new HashSet<>(Arrays.asList(
            "sag ol", "tesekkur ederim", "thank you", "hey sovra"));

    private static final Set<String> CLOSE_FILLER_ADVERBS = new HashSet<>(Arrays.asList(
            "artik", "simdi", "simdilik", "lutfen"));

    private static final Set<String> EXACT_CLOSE_PHRASES = new HashSet<>(Arrays.asList(
            "kapat", "kapatabilirsin", "kapatalim", "kapatir misin", "kapativer",
            "kapatayim", "kapatiyorum", "kapan", "kapanabilirsin",
            "bitir", "bitireyim", "bitirelim", "bitiriyorum", "bitirebilirsin", "bitirir misin",
            "sonlandir", "sonlandirayim", "sonlandiralim", "sonlandiriyorum", "sonlandirabilirsin",
            "durdur", "dur", "sus", "yeter", "bu kadar", "bu kadar yeter", "bu kadar yeterli",
            "baska bir sey yok", "baska birsey yok", "baska bir sey istemiyorum",
            "cik", "cikis", "cikis yap", "uykuya gec", "uykuya don",
            "beklemeye gec", "beklemeye don",
            "konusma bitti", "sohbet bitti", "oturum bitti", "isimiz bitti",
            "gorusuruz", "gorusmek uzere", "hosca kal", "hoscakal", "kendine iyi bak",
            "bay bay", "baybay", "bye", "bye bye", "goodbye", "see you",
            "good night", "iyi geceler",
            "close", "close chat", "close panel", "end chat", "end session",
            "end conversation", "stop listening"));

    private static final Set<String> CLOSE_TARGETS = new HashSet<>(Arrays.asList(
            "konusmayi", "konusmamizi", "konusma", "sohbeti", "sohbetimizi", "sohbet",
            "oturumu", "oturumumuzu", "oturum", "paneli", "pencereyi", "ekrani",
            "botu", "asistani", "sesi", "sesliyi", "sesli sohbeti", "sesli konusmayi",
            "dinlemeyi", "mikrofonu", "bunu", "kendini"));

    private static final Set<String> CLOSE_VERBS = new HashSet<>(Arrays.asList(
            "kapat", "kapatabilirsin", "kapatalim", "kapatir misin", "kapativer",
            "kapatayim", "kapatiyorum",
            "bitir", "bitireyim", "bitirelim", "bitiriyorum", "bitirebilirsin", "bitirir misin",
            "sonlandir", "sonlandirayim", "sonlandiralim", "sonlandiriyorum", "sonlandirabilirsin",
            "durdur", "durdurayim", "durduralim", "kes", "keselim"));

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

    /** Tek başına, kısa söylenip STT'nin "Hey Sovra"yı yarım duyduğu güçlü hitap ön ekleri. */
    private static final Set<String> NEAR_MISS_HEADS = new HashSet<>(Arrays.asList(
            "hey", "ey", "hay", "hei", "hee", "hi"));
    /** Tek başına yalnızca gerçekten Sovra'ya özgü (TV'de sık geçen "sonra/sofra" hariç) kelimeler. */
    private static final Set<String> NEAR_MISS_SINGLE = new HashSet<>(Arrays.asList(
            "sovra", "sovvra", "savra", "sorva", "sevra", "sobra", "suvra", "sovram",
            "sovre", "sopra", "sohra", "zovra",
            "heysovra", "eysovra", "heysonra", "eysonra", "heyson", "eyson", "heysofra"));
    /** "Hey/Ey" ön ekinden sonra kesilmiş yarım "Sovra" kökleri. */
    private static final Set<String> NEAR_MISS_TRUNCATED_TAILS = new HashSet<>(Arrays.asList(
            "son", "sov", "sof", "sovr", "sorv", "sofr"));

    /**
     * Cihaz içi akışlı tanımada kısa ve tek başına söylenen bir ifadenin (ör. "Ey son", "Hey son",
     * "Sovra", "Ey sonra") yarım duyulmuş "Hey Sovra" olup olmadığını söyler. TV'de sık geçen
     * tekil gündelik Türkçe kelimeleri ("sonra", "sofra") ve belirsiz iki kelimelik kalıpları
     * ("en son", "a so...", "e sonra") reddeder.
     */
    public static boolean isIsolatedNearMissWake(String transcript) {
        if (transcript == null) return false;
        List<Token> tokens = tokenize(transcript.trim());
        if (tokens.isEmpty() || tokens.size() > 2) return false;
        if (tokens.size() == 1) {
            String only = tokens.get(0).norm;
            if (AMBIGUOUS_SOVRA_TOKENS.contains(only)) return false;
            return NEAR_MISS_SINGLE.contains(only) || isSovraToken(only);
        }
        String first = tokens.get(0).norm;
        String second = tokens.get(1).norm;
        if (!NEAR_MISS_HEADS.contains(first)) return false;
        return NEAR_MISS_TRUNCATED_TAILS.contains(second) || isSovraToken(second);
    }

    /** Cümle ortasında belirsiz "sonra / sofra" varyantlarını kabul eden güçlü hitap ön ekleri. */
    private static final Set<String> STREAM_STRONG_PREFIXES = new HashSet<>(Arrays.asList(
            "hey", "hay", "hei", "hee"));

    /**
     * Cihaz içi akışlı tanıma için uyanma eşleştirici. Önce standart {@link #match} denenir;
     * eşleşmezse kesintisiz konuşma (TV / ortam sesi) içinde araya noktalama girdikten sonra
     * söylenen "..., hey Sovra, ..." hitabını da yakalar. Belirsiz "sonra / sofra" varyantları
     * cümle ortasında yalnızca "hey / hay" ön ekiyle ve araya noktalama girdiyse kabul edilir.
     */
    public static MatchResult matchStreaming(String transcript) {
        MatchResult direct = match(transcript);
        if (direct.matched || transcript == null) return direct;
        String trimmed = transcript.trim();
        List<Token> tokens = tokenize(trimmed);
        for (int i = 1; i < tokens.size(); i++) {
            Token first = tokens.get(i);
            String before = trimmed.substring(tokens.get(i - 1).end, first.start);
            boolean punctuated = before.indexOf(',') >= 0
                    || before.indexOf('.') >= 0
                    || before.indexOf('!') >= 0
                    || before.indexOf('?') >= 0
                    || before.indexOf(';') >= 0
                    || before.indexOf(':') >= 0;
            if (isJoinedWakeToken(first.norm)) {
                return MatchResult.matched(first.raw, extractCommandAfter(trimmed, first.end));
            }
            if (i + 1 >= tokens.size()) break;
            Token second = tokens.get(i + 1);
            if (!WAKE_PREFIXES.contains(first.norm) || !isSovraToken(second.norm)) continue;
            if (AMBIGUOUS_SOVRA_TOKENS.contains(second.norm)) {
                if (!punctuated || !STREAM_STRONG_PREFIXES.contains(first.norm)) continue;
            } else if (!punctuated && !STREAM_STRONG_PREFIXES.contains(first.norm)) {
                continue;
            }
            String matchedPhrase = trimmed.substring(first.start, second.end);
            return MatchResult.matched(matchedPhrase, extractCommandAfter(trimmed, second.end));
        }
        return MatchResult.noMatch();
    }

    /**
     * Kullanıcının konuşmayı veya oturumu kapatma isteğini ("kapat", "konuşmayı bitireyim",
     * "oturumu sonlandır", "görüşürüz" vb.) algılar; proje görevlerindeki kapat ifadelerinde
     * yanlış pozitif üretmemek için sarmalayıcı + çekirdek tam eşleşme uygular.
     */
    public static boolean isCloseCommand(String transcript) {
        if (transcript == null) return false;
        String trimmed = transcript.trim();
        if (trimmed.isEmpty()) return false;

        MatchResult wake = match(trimmed);
        String effective = (wake.matched && !wake.commandText.isEmpty()) ? wake.commandText : trimmed;
        List<Token> tokens = tokenize(effective);
        if (tokens.isEmpty()) return false;

        List<String> words = new ArrayList<>(tokens.size());
        for (Token t : tokens) {
            words.add(t.norm);
        }

        List<String> remaining = stripCloseWrappers(words);
        if (remaining.isEmpty()) return false;

        String core = joinWords(remaining);
        if (EXACT_CLOSE_PHRASES.contains(core) || matchTargetAndVerb(remaining)) {
            return true;
        }

        List<String> compact = new ArrayList<>(remaining.size());
        for (String w : remaining) {
            if (!CLOSE_FILLER_ADVERBS.contains(w)) {
                compact.add(w);
            }
        }
        if (!compact.isEmpty() && compact.size() < remaining.size()) {
            String compactCore = joinWords(compact);
            return EXACT_CLOSE_PHRASES.contains(compactCore) || matchTargetAndVerb(compact);
        }

        return false;
    }

    private static List<String> stripCloseWrappers(List<String> words) {
        int start = 0;
        int end = words.size();
        boolean changed = true;
        while (changed && start < end) {
            changed = false;
            if (end - start >= 2) {
                String headPair = words.get(start) + " " + words.get(start + 1);
                if (CLOSE_LEADING_DOUBLE_WRAPPERS.contains(headPair)) {
                    start += 2;
                    changed = true;
                    continue;
                }
            }
            if (CLOSE_LEADING_SINGLE_WRAPPERS.contains(words.get(start))) {
                start += 1;
                changed = true;
                continue;
            }
            if (end - start >= 2) {
                String tailPair = words.get(end - 2) + " " + words.get(end - 1);
                if (CLOSE_TRAILING_DOUBLE_WRAPPERS.contains(tailPair)) {
                    end -= 2;
                    changed = true;
                    continue;
                }
            }
            if (CLOSE_TRAILING_SINGLE_WRAPPERS.contains(words.get(end - 1))) {
                end -= 1;
                changed = true;
            }
        }
        return words.subList(start, end);
    }

    private static boolean matchTargetAndVerb(List<String> words) {
        if (words.size() < 2 || words.size() > 4) return false;
        for (int split = 1; split < words.size(); split++) {
            String target = joinRange(words, 0, split);
            String verb = joinRange(words, split, words.size());
            if (CLOSE_TARGETS.contains(target) && CLOSE_VERBS.contains(verb)) {
                return true;
            }
        }
        return false;
    }

    private static String joinWords(List<String> words) {
        return joinRange(words, 0, words.size());
    }

    private static String joinRange(List<String> words, int from, int to) {
        StringBuilder sb = new StringBuilder();
        for (int i = from; i < to; i++) {
            if (i > from) sb.append(' ');
            sb.append(words.get(i));
        }
        return sb.toString();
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
