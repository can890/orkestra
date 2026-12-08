package app.orkestra.mobile.heysovra;

import android.content.Context;
import app.orkestra.mobile.phonecontrol.AppMatcher;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Hem Mac hem Huawei çevrimdışıyken yüksek değerli yerel Türkçe sesli/yazılı komutları
 * doğrudan telefonda (`HeySovraPhoneActions`) yürütür ve çevrimdışı Atlas notlarını
 * bağlantı geldiğinde gönderilmek üzere kuyruğa alır.
 */
public final class HeySovraOfflineFallback {
    public static final String OFFLINE_ATLAS_NOTE_QUEUED_REPLY =
            "Çevrimdışısın, notunu kuyruğa aldım; bağlantı gelince Atlas'a göndereceğim.";

    private static final Locale TR = new Locale("tr", "TR");

    private static final Pattern ATLAS_NOTE_PATTERN = Pattern.compile(
            "(?:^|\\b)(?:atlas['’]?a|atlasa|atlas\\s+not(?:u|ları|lar)?)\\s*(?:not\\s*(?:al|ekle|yaz|kaydet)|notu?)?\\s*[:\\-–—]?\\s*(.+)$",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern ATLAS_NOTE_ALT_PATTERN = Pattern.compile(
            "^(?:not\\s*(?:al|ekle|yaz)\\s+(?:atlas['’]?a|atlasa))\\s*[:\\-–—]?\\s*(.+)$",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);

    private static final Pattern ALARM_TIME_COLON = Pattern.compile("\\b([01]?\\d|2[0-3])\\s*[:.]\\s*([0-5]\\d)\\b");
    private static final Pattern ALARM_HOUR_HALF = Pattern.compile("\\b([01]?\\d|2[0-3])\\s*bu[cç]u(?:k|ğa|ga)\\b");
    private static final Pattern ALARM_HOUR_SPACE_MIN = Pattern.compile(
            "(?:saat\\s+|sabah\\s+|ak[sş]am\\s+|gece\\s+)?([01]?\\d|2[0-3])\\s+([0-5]\\d)\\b");
    private static final Pattern ALARM_SINGLE_HOUR = Pattern.compile(
            "(?:saat\\s+|sabah\\s+|ak[sş]am\\s+|gece\\s+)?\\b([01]?\\d|2[0-3])(?:['’]?(?:e|a|ye|ya))?\\b");

    private static final Pattern TIMER_HOURS = Pattern.compile("(\\d{1,2})\\s*saat(?:lik)?\\b");
    private static final Pattern TIMER_MINUTES = Pattern.compile("(\\d{1,3})\\s*(?:dakika(?:l[ıi]k)?|dk)\\b");
    private static final Pattern TIMER_SECONDS = Pattern.compile("(\\d{1,4})\\s*(?:saniye(?:lik)?|sn)\\b");

    private static final Pattern NAV_HARITADA_YOL = Pattern.compile(
            "(?:haritada|haritadan|haritalarda)\\s+(.+?)\\s+(?:i[cç]in\\s+)?(?:yol\\s+tarifi|navigasyon|g[oö]ster|git).*$",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern NAV_DEST_YOL = Pattern.compile(
            "^(.+?)\\s+(?:i[cç]in\\s+)?(?:yol\\s+tarifi(?:ni)?|navigasyon(?:u)?)(?:\\s+(?:a[cç]|ba[sş]lat|ver|g[oö]ster))?$",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern NAV_YOL_DEST = Pattern.compile(
            "^(?:yol\\s+tarifi|navigasyon)\\s*[:\\-]?\\s*(.+)$",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);

    private static final Pattern OPEN_APP_PATTERN = Pattern.compile(
            "^(.+?)\\s*(?:uygulamas[ıi]n[ıi]\\s+)?a[cç](?:ar\\s*m[ıi]s[ıi]n|\\s*l[uü]tfen)?$",
            Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);

    public enum Kind {
        NONE,
        PHONE_ACTION,
        QUEUE_ATLAS_NOTE
    }

    public static final class Match {
        public final Kind kind;
        public final HeySovraPhoneActions.ClientAction clientAction;
        public final String noteText;

        private Match(Kind kind, HeySovraPhoneActions.ClientAction clientAction, String noteText) {
            this.kind = kind == null ? Kind.NONE : kind;
            this.clientAction = clientAction;
            this.noteText = noteText == null ? "" : noteText.trim();
        }

        public static Match none() {
            return new Match(Kind.NONE, null, "");
        }

        public static Match phoneAction(HeySovraPhoneActions.ClientAction action) {
            return new Match(Kind.PHONE_ACTION, action, "");
        }

        public static Match queueAtlasNote(String noteText) {
            return new Match(Kind.QUEUE_ATLAS_NOTE, null, noteText);
        }

        public boolean isMatched() {
            return kind != Kind.NONE;
        }
    }

    public static final class ExecutionResult {
        public final boolean handled;
        public final boolean ok;
        public final boolean queuedAtlasNote;
        public final String replyText;
        public final HeySovraPhoneActions.ClientAction clientAction;

        public ExecutionResult(
                boolean handled,
                boolean ok,
                boolean queuedAtlasNote,
                String replyText,
                HeySovraPhoneActions.ClientAction clientAction) {
            this.handled = handled;
            this.ok = ok;
            this.queuedAtlasNote = queuedAtlasNote;
            this.replyText = replyText == null ? "" : replyText.trim();
            this.clientAction = clientAction;
        }

        public static ExecutionResult notHandled() {
            return new ExecutionResult(false, false, false, "", null);
        }
    }

    private HeySovraOfflineFallback() {}

    /**
     * Çevrimdışı yerel Türkçe komutu ayrıştırır (saf JVM, JUnit ile doğrudan test edilir).
     * Başındaki "Hey Sovra" hitabını otomatik sıyırır.
     */
    public static Match parseCommand(String rawText) {
        if (rawText == null) return Match.none();
        String trimmed = stripWakePrefix(rawText.trim());
        if (trimmed.isEmpty()) return Match.none();

        // 1) "Atlas'a not al: ..." (öncelikli; içinde başka kelimeler geçebilir)
        String atlasNote = extractAtlasNote(trimmed);
        if (!atlasNote.isEmpty()) {
            return Match.queueAtlasNote(atlasNote);
        }

        String norm = AppMatcher.normalize(trimmed);
        if (norm.isEmpty()) return Match.none();

        // 2) El feneri ("feneri aç/kapat", "el fenerini aç/kapat")
        if (norm.contains("fener") || norm.contains("el feneri") || norm.contains("flashlight")) {
            Map<String, Object> params = new LinkedHashMap<>();
            params.put("control", "flashlight");
            if (containsOffVerb(norm)) {
                params.put("enabled", false);
            } else if (containsOnVerb(norm)) {
                params.put("enabled", true);
            }
            return Match.phoneAction(new HeySovraPhoneActions.ClientAction(
                    HeySovraPhoneActions.ACTION_DEVICE_CONTROL, params));
        }

        // 3) Alarm ("alarm kur 07:30", "saat 7 buçuğa alarm kur")
        if (norm.contains("alarm")) {
            HeySovraPhoneActions.ClientAction alarm = parseAlarmAction(trimmed, norm);
            if (alarm != null) return Match.phoneAction(alarm);
        }

        // 4) Zamanlayıcı / Sayaç ("zamanlayıcı kur 5 dakika", "30 saniye sayaç kur")
        if (norm.contains("zamanlayici") || norm.contains("sayac") || norm.contains("timer")) {
            HeySovraPhoneActions.ClientAction timer = parseTimerAction(norm);
            if (timer != null) return Match.phoneAction(timer);
        }

        // 5) Ses kontrolü ("sesi aç/artır/kıs/azalt/kapat", "sessize al")
        if (norm.contains("sesi") || norm.equals("sessiz") || norm.contains("sessize")) {
            HeySovraPhoneActions.ClientAction volume = parseVolumeAction(norm);
            if (volume != null) return Match.phoneAction(volume);
        }

        // 6) Müzik / Medya kontrolü ("müziği durdur/başlat/devam ettir", "sonraki şarkı")
        if (norm.contains("muzik")
                || norm.contains("muzigi")
                || norm.contains("sarki")
                || norm.contains("medya")) {
            HeySovraPhoneActions.ClientAction media = parseMediaAction(norm);
            if (media != null) return Match.phoneAction(media);
        }

        // 7) Harita / Yol tarifi ("haritada ... yol tarifi", "Kadıköy yol tarifi")
        if (norm.contains("yol tarifi") || norm.contains("navigasyon") || norm.contains("haritada")) {
            HeySovraPhoneActions.ClientAction nav = parseNavigateAction(trimmed);
            if (nav != null) return Match.phoneAction(nav);
        }

        // 8) Uygulama açma ("<uygulama> aç", "WhatsApp'ı aç")
        HeySovraPhoneActions.ClientAction openApp = parseOpenAppAction(trimmed);
        if (openApp != null) {
            return Match.phoneAction(openApp);
        }

        return Match.none();
    }

    /** Ayrıştırılan komutu yerel telefonda yürütür veya çevrimdışı Atlas notunu kuyruğa ekler. */
    public static ExecutionResult execute(Context context, HeySovraPrefs prefs, String rawText) {
        Match match = parseCommand(rawText);
        if (!match.isMatched()) {
            return ExecutionResult.notHandled();
        }
        if (match.kind == Kind.QUEUE_ATLAS_NOTE) {
            boolean queued = prefs != null && prefs.enqueueOfflineAtlasNote(match.noteText);
            return new ExecutionResult(
                    true,
                    queued,
                    queued,
                    queued ? OFFLINE_ATLAS_NOTE_QUEUED_REPLY : "Not kuyruğa alınamadı.",
                    null);
        }
        HeySovraPhoneActions.ActionResult actionRes = HeySovraPhoneActions.execute(context, match.clientAction);
        return new ExecutionResult(
                true,
                actionRes.ok,
                false,
                actionRes.message,
                match.clientAction);
    }

    private static String stripWakePrefix(String text) {
        WakeWordMatcher.MatchResult wake = WakeWordMatcher.match(text);
        if (wake.matched && !wake.commandText.isEmpty()) {
            return wake.commandText.trim();
        }
        return text;
    }

    private static String extractAtlasNote(String raw) {
        String norm = AppMatcher.normalize(raw);
        if (!norm.contains("atlas")) return "";
        if (!norm.contains("not")) return "";

        Matcher alt = ATLAS_NOTE_ALT_PATTERN.matcher(raw);
        if (alt.find()) {
            String note = cleanNoteText(alt.group(1));
            if (!note.isEmpty()) return note;
        }
        Matcher m = ATLAS_NOTE_PATTERN.matcher(raw);
        if (m.find()) {
            String note = cleanNoteText(m.group(1));
            if (!note.isEmpty()) return note;
        }
        return "";
    }

    private static String cleanNoteText(String raw) {
        if (raw == null) return "";
        String clean = raw.trim();
        while (!clean.isEmpty() && (clean.charAt(0) == ':' || clean.charAt(0) == '-'
                || clean.charAt(0) == '–' || clean.charAt(0) == '—' || clean.charAt(0) == ',')) {
            clean = clean.substring(1).trim();
        }
        return clean;
    }

    private static HeySovraPhoneActions.ClientAction parseAlarmAction(String raw, String norm) {
        int hour = -1;
        int minute = 0;

        Matcher colon = ALARM_TIME_COLON.matcher(raw);
        if (colon.find()) {
            hour = parseIntSafe(colon.group(1), -1);
            minute = parseIntSafe(colon.group(2), 0);
        } else {
            Matcher half = ALARM_HOUR_HALF.matcher(raw.toLowerCase(TR));
            if (half.find()) {
                hour = parseIntSafe(half.group(1), -1);
                minute = 30;
            } else {
                Matcher spaceMin = ALARM_HOUR_SPACE_MIN.matcher(norm);
                if (spaceMin.find()) {
                    hour = parseIntSafe(spaceMin.group(1), -1);
                    minute = parseIntSafe(spaceMin.group(2), 0);
                } else {
                    Matcher single = ALARM_SINGLE_HOUR.matcher(norm);
                    if (single.find()) {
                        hour = parseIntSafe(single.group(1), -1);
                        minute = 0;
                    }
                }
            }
        }

        if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
        if ((norm.contains("aksam") || norm.contains("gece")) && hour >= 1 && hour <= 11) {
            hour += 12;
        }
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("hour", hour);
        params.put("minute", minute);
        params.put("skipUi", true);
        return new HeySovraPhoneActions.ClientAction(HeySovraPhoneActions.ACTION_SET_ALARM, params);
    }

    private static HeySovraPhoneActions.ClientAction parseTimerAction(String norm) {
        int hours = 0;
        int minutes = 0;
        int seconds = 0;

        Matcher mh = TIMER_HOURS.matcher(norm);
        if (mh.find()) hours = parseIntSafe(mh.group(1), 0);
        Matcher mm = TIMER_MINUTES.matcher(norm);
        if (mm.find()) minutes = parseIntSafe(mm.group(1), 0);
        Matcher ms = TIMER_SECONDS.matcher(norm);
        if (ms.find()) seconds = parseIntSafe(ms.group(1), 0);

        if (hours <= 0 && minutes <= 0 && seconds <= 0) return null;
        Map<String, Object> params = new LinkedHashMap<>();
        if (hours > 0) params.put("hours", hours);
        if (minutes > 0) params.put("minutes", minutes);
        if (seconds > 0) params.put("seconds", seconds);
        params.put("skipUi", true);
        return new HeySovraPhoneActions.ClientAction(HeySovraPhoneActions.ACTION_SET_TIMER, params);
    }

    private static HeySovraPhoneActions.ClientAction parseVolumeAction(String norm) {
        String value = "";
        if (norm.contains("sessiz") || norm.contains("kapat") || norm.contains("sustur")) {
            value = "mute";
        } else if (norm.contains("kis") || norm.contains("azalt") || norm.contains("dusur") || norm.contains("alcalt")) {
            value = "down";
        } else if (norm.contains("ac") || norm.contains("artir") || norm.contains("yukselt") || norm.contains("cogalt")) {
            value = "up";
        }
        if (value.isEmpty()) return null;
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("control", "volume");
        params.put("value", value);
        return new HeySovraPhoneActions.ClientAction(HeySovraPhoneActions.ACTION_DEVICE_CONTROL, params);
    }

    private static HeySovraPhoneActions.ClientAction parseMediaAction(String norm) {
        String value = "";
        if (norm.contains("sonraki") || norm.contains("ileri") || norm.contains("gec") || norm.contains("atla")) {
            value = "next";
        } else if (norm.contains("onceki") || norm.contains("geri")) {
            value = "prev";
        } else if (norm.contains("durdur") || norm.contains("duraklat") || norm.contains("kapat") || norm.contains("kes")) {
            value = "pause";
        } else if (norm.contains("baslat") || norm.contains("devam") || norm.contains("oynat") || norm.contains("cal") || norm.contains("ac")) {
            value = "play";
        }
        if (value.isEmpty()) return null;
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("control", "media");
        params.put("value", value);
        return new HeySovraPhoneActions.ClientAction(HeySovraPhoneActions.ACTION_DEVICE_CONTROL, params);
    }

    private static HeySovraPhoneActions.ClientAction parseNavigateAction(String raw) {
        String destination = "";
        Matcher m1 = NAV_HARITADA_YOL.matcher(raw);
        if (m1.find()) {
            destination = m1.group(1);
        } else {
            Matcher m2 = NAV_DEST_YOL.matcher(raw);
            if (m2.find()) {
                destination = m2.group(1);
            } else {
                Matcher m3 = NAV_YOL_DEST.matcher(raw);
                if (m3.find()) {
                    destination = m3.group(1);
                }
            }
        }
        destination = cleanDestination(destination);
        if (destination.isEmpty()) return null;
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("destination", destination);
        return new HeySovraPhoneActions.ClientAction(HeySovraPhoneActions.ACTION_NAVIGATE, params);
    }

    private static String cleanDestination(String raw) {
        if (raw == null) return "";
        String clean = raw.trim();
        clean = clean.replaceFirst("(?i)^(?:haritada|haritalarda|google\\s+maps['’]?te)\\s+", "").trim();
        clean = clean.replaceFirst("(?i)\\s+(?:i[cç]in|adresine|konumuna)$", "").trim();
        clean = clean.replaceFirst("['’](?:e|a|ye|ya|de|da|te|ta)$", "").trim();
        return clean;
    }

    private static HeySovraPhoneActions.ClientAction parseOpenAppAction(String raw) {
        Matcher m = OPEN_APP_PATTERN.matcher(raw);
        if (!m.find()) return null;
        String candidate = m.group(1);
        if (candidate == null) return null;
        candidate = candidate.trim();
        // Türkçe belirtme eki ("WhatsApp'ı", "Spotify'ı", "Ayarları") temizliği.
        candidate = candidate.replaceFirst("['’](?:[ıiuü]|y[ıiuü])$", "").trim();
        String norm = AppMatcher.normalize(candidate);
        if (norm.isEmpty() || norm.length() > 40) return null;
        // 4 kelimeden uzun genel cümleleri uygulama adı sanma.
        if (norm.split("\\s+").length > 3) return null;
        if ("fener".equals(norm) || "feneri".equals(norm) || "el feneri".equals(norm)
                || "ses".equals(norm) || "sesi".equals(norm) || "muzik".equals(norm) || "muzigi".equals(norm)) {
            return null;
        }
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("app", candidate);
        return new HeySovraPhoneActions.ClientAction(HeySovraPhoneActions.ACTION_OPEN_APP, params);
    }

    private static boolean containsOnVerb(String norm) {
        return norm.contains("ac") || norm.contains("yak") || norm.contains("baslat") || norm.contains("on");
    }

    private static boolean containsOffVerb(String norm) {
        return norm.contains("kapat") || norm.contains("sondur") || norm.contains("durdur") || norm.contains("off");
    }

    private static int parseIntSafe(String raw, int fallback) {
        if (raw == null || raw.trim().isEmpty()) return fallback;
        try {
            return Integer.parseInt(raw.trim());
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }
}
