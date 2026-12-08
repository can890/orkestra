package app.orkestra.mobile.heysovra;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraManager;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.AlarmClock;
import android.provider.ContactsContract;
import android.provider.Settings;
import android.view.KeyEvent;
import androidx.core.content.ContextCompat;
import app.orkestra.mobile.phonecontrol.AppMatcher;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.json.JSONObject;

/**
 * Masaüstü/Huawei yönlendiricisinin döndürdüğü `clientAction` komutlarını doğrudan Android
 * cihazda hızlı ve güvenli biçimde yürütür (uygulama açma, güvenli arama ekranı, alarm/zamanlayıcı,
 * navigasyon, fener/medya/ses/DND kontrolü ve bildirim özeti).
 */
public final class HeySovraPhoneActions {
    public static final String ACTION_OPEN_APP = "open_app";
    public static final String ACTION_DIAL_CONTACT = "dial_contact";
    public static final String ACTION_SET_ALARM = "set_alarm";
    public static final String ACTION_SET_TIMER = "set_timer";
    public static final String ACTION_NAVIGATE = "navigate";
    public static final String ACTION_DEVICE_CONTROL = "device_control";
    public static final String ACTION_READ_NOTIFICATIONS = "read_notifications";

    private static final Set<String> SUPPORTED_ACTIONS = Collections.unmodifiableSet(
            new LinkedHashSet<>(Arrays.asList(
                    ACTION_OPEN_APP,
                    ACTION_DIAL_CONTACT,
                    ACTION_SET_ALARM,
                    ACTION_SET_TIMER,
                    ACTION_NAVIGATE,
                    ACTION_DEVICE_CONTROL,
                    ACTION_READ_NOTIFICATIONS)));

    private static volatile boolean flashlightOn = false;

    private HeySovraPhoneActions() {}

    /** Wave 2 sözleşmesi: `{ type, params: Record<string, string | number | boolean> }`. */
    public static final class ClientAction {
        public final String type;
        public final Map<String, Object> params;

        public ClientAction(String type, Map<String, Object> params) {
            this.type = type == null ? "" : type.trim();
            this.params = params == null
                    ? Collections.emptyMap()
                    : Collections.unmodifiableMap(new LinkedHashMap<>(params));
        }

        public static ClientAction fromJson(JSONObject obj) {
            if (obj == null) return null;
            String type = obj.optString("type", "").trim();
            if (!SUPPORTED_ACTIONS.contains(type)) return null;
            Map<String, Object> parsedParams = new LinkedHashMap<>();
            JSONObject rawParams = obj.optJSONObject("params");
            if (rawParams != null) {
                Iterator<String> keys = rawParams.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    if (key == null || key.trim().isEmpty()) continue;
                    Object val = rawParams.opt(key);
                    if (val instanceof String || val instanceof Number || val instanceof Boolean) {
                        parsedParams.put(key, val);
                    }
                }
            }
            return new ClientAction(type, parsedParams);
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("type", type);
                JSONObject p = new JSONObject();
                for (Map.Entry<String, Object> entry : params.entrySet()) {
                    p.put(entry.getKey(), entry.getValue());
                }
                obj.put("params", p);
            } catch (Exception ignored) {
            }
            return obj;
        }

        public String optString(String... keys) {
            if (keys == null) return "";
            for (String key : keys) {
                Object val = params.get(key);
                if (val instanceof String) {
                    String s = ((String) val).trim();
                    if (!s.isEmpty()) return s;
                } else if (val instanceof Number) {
                    return String.valueOf(val);
                }
            }
            return "";
        }

        public Integer optInt(String... keys) {
            if (keys == null) return null;
            for (String key : keys) {
                Object val = params.get(key);
                if (val instanceof Number) {
                    return ((Number) val).intValue();
                }
                if (val instanceof String) {
                    String s = ((String) val).trim();
                    if (!s.isEmpty()) {
                        try {
                            return (int) Math.round(Double.parseDouble(s));
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
            }
            return null;
        }

        public Boolean optBoolean(String... keys) {
            if (keys == null) return null;
            for (String key : keys) {
                Object val = params.get(key);
                if (val instanceof Boolean) return (Boolean) val;
                if (val instanceof String) {
                    String lower = ((String) val).trim().toLowerCase(Locale.ROOT);
                    if ("true".equals(lower) || "1".equals(lower) || "on".equals(lower)
                            || "ac".equals(lower) || "aç".equals(lower)
                            || "acik".equals(lower) || "açık".equals(lower)
                            || "enable".equals(lower) || "enabled".equals(lower)
                            || "yes".equals(lower)) {
                        return Boolean.TRUE;
                    }
                    if ("false".equals(lower) || "0".equals(lower) || "off".equals(lower)
                            || "kapat".equals(lower) || "kapali".equals(lower) || "kapalı".equals(lower)
                            || "disable".equals(lower) || "disabled".equals(lower)
                            || "no".equals(lower)) {
                        return Boolean.FALSE;
                    }
                }
            }
            return null;
        }
    }

    public static final class ActionResult {
        public final boolean ok;
        public final String actionType;
        public final String message;
        public final boolean needsPermission;
        public final String settingsTarget;

        public ActionResult(
                boolean ok,
                String actionType,
                String message,
                boolean needsPermission,
                String settingsTarget) {
            this.ok = ok;
            this.actionType = actionType == null ? "" : actionType;
            this.message = message == null ? "" : message;
            this.needsPermission = needsPermission;
            this.settingsTarget = settingsTarget == null ? "" : settingsTarget;
        }

        public static ActionResult ok(String actionType, String message) {
            return new ActionResult(true, actionType, message, false, "");
        }

        public static ActionResult fail(String actionType, String message) {
            return new ActionResult(false, actionType, message, false, "");
        }

        public static ActionResult permissionNeeded(
                String actionType, String message, String settingsTarget) {
            return new ActionResult(false, actionType, message, true, settingsTarget);
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("ok", ok);
                obj.put("actionType", actionType);
                obj.put("message", message);
                obj.put("needsPermission", needsPermission);
                if (!settingsTarget.isEmpty()) {
                    obj.put("settingsTarget", settingsTarget);
                }
            } catch (Exception ignored) {
            }
            return obj;
        }
    }

    public static ActionResult execute(Context context, ClientAction action) {
        if (context == null || action == null) {
            return ActionResult.fail("", "Geçersiz telefon eylemi.");
        }
        Context app = context.getApplicationContext();
        switch (action.type) {
            case ACTION_OPEN_APP:
                return executeOpenApp(app, action);
            case ACTION_DIAL_CONTACT:
                return executeDialContact(app, action);
            case ACTION_SET_ALARM:
                return executeSetAlarm(app, action);
            case ACTION_SET_TIMER:
                return executeSetTimer(app, action);
            case ACTION_NAVIGATE:
                return executeNavigate(app, action);
            case ACTION_DEVICE_CONTROL:
                return executeDeviceControl(app, action);
            case ACTION_READ_NOTIFICATIONS:
                return executeReadNotifications(app);
            default:
                return ActionResult.fail(action.type, "Desteklenmeyen telefon eylemi.");
        }
    }

    // ── 1. Uygulama Açma (`open_app`) ─────────────────────────────────────────

    private static final Map<String, List<String>> APP_SYNONYMS = buildAppSynonyms();

    private static Map<String, List<String>> buildAppSynonyms() {
        Map<String, List<String>> map = new HashMap<>();
        registerSynonymGroup(map, "ayarlar", "settings");
        registerSynonymGroup(map, "kamera", "camera");
        registerSynonymGroup(map, "galeri", "gallery", "fotograflar", "photos");
        registerSynonymGroup(map, "haritalar", "harita", "maps", "google maps");
        registerSynonymGroup(map, "saat", "clock", "alarm");
        registerSynonymGroup(map, "telefon", "phone", "arama", "dialer");
        registerSynonymGroup(map, "mesajlar", "messages", "sms");
        registerSynonymGroup(map, "hesap makinesi", "calculator");
        registerSynonymGroup(map, "takvim", "calendar");
        registerSynonymGroup(map, "notlar", "notes", "keep");
        registerSynonymGroup(map, "tarayici", "browser", "chrome");
        registerSynonymGroup(map, "posta", "mail", "e posta", "gmail");
        registerSynonymGroup(map, "whatsapp", "vatsap", "watsap");
        registerSynonymGroup(map, "youtube", "yutub");
        registerSynonymGroup(map, "instagram", "insta");
        registerSynonymGroup(map, "spotify", "muzik", "music");
        registerSynonymGroup(map, "dosyalar", "files", "dosya yoneticisi");
        registerSynonymGroup(map, "kisiler", "rehber", "contacts");
        return Collections.unmodifiableMap(map);
    }

    private static void registerSynonymGroup(Map<String, List<String>> map, String... terms) {
        List<String> list = Collections.unmodifiableList(Arrays.asList(terms));
        for (String term : terms) {
            map.put(AppMatcher.normalize(term), list);
        }
    }

    /** Türkçe / İngilizce uygulama adı sorgusunu olası eşanlamlılarla genişletir (JUnit test edilebilir). */
    public static List<String> resolveAppQueryAliases(String rawQuery) {
        String normalized = AppMatcher.normalize(rawQuery);
        if (normalized.isEmpty()) return Collections.emptyList();
        LinkedHashSet<String> queries = new LinkedHashSet<>();
        queries.add(normalized);
        List<String> group = APP_SYNONYMS.get(normalized);
        if (group != null) {
            for (String item : group) {
                queries.add(AppMatcher.normalize(item));
            }
        }
        return new ArrayList<>(queries);
    }

    /** Yüklü uygulamalar listesinde paket adı veya Türkçe/İngilizce bulanık eşleştirme yapar. */
    public static AppMatcher.App findBestLaunchableApp(
            String query, String explicitPackage, List<AppMatcher.App> installedApps) {
        if (installedApps == null || installedApps.isEmpty()) return null;
        String cleanPkg = explicitPackage == null ? "" : explicitPackage.trim();
        if (!cleanPkg.isEmpty()) {
            for (AppMatcher.App app : installedApps) {
                if (cleanPkg.equalsIgnoreCase(app.packageName)) return app;
            }
        }
        String cleanQuery = query == null ? "" : query.trim();
        if (!cleanQuery.isEmpty() && cleanQuery.contains(".")) {
            for (AppMatcher.App app : installedApps) {
                if (cleanQuery.equalsIgnoreCase(app.packageName)) return app;
            }
        }
        List<String> aliases = resolveAppQueryAliases(cleanQuery);
        for (String candidateQuery : aliases) {
            AppMatcher.Result res = AppMatcher.find(candidateQuery, installedApps);
            if (res.match != null) return res.match;
        }
        for (String candidateQuery : aliases) {
            AppMatcher.Result res = AppMatcher.find(candidateQuery, installedApps);
            if (!res.candidates.isEmpty()) return res.candidates.get(0);
        }
        return null;
    }

    /** `open_app` parametrelerinden uygulama sorgusunu çıkarır (JUnit test edilebilir). */
    public static String resolveOpenAppQuery(ClientAction action) {
        if (action == null) return "";
        return action.optString("app", "appName", "name", "target", "query");
    }

    /** `open_app` parametrelerinden açık paket adını çıkarır (JUnit test edilebilir). */
    public static String resolveOpenAppPackage(ClientAction action) {
        if (action == null) return "";
        return action.optString("packageName", "package");
    }

    private static ActionResult executeOpenApp(Context context, ClientAction action) {
        String query = resolveOpenAppQuery(action);
        String pkg = resolveOpenAppPackage(action);
        if (query.isEmpty() && pkg.isEmpty()) {
            return ActionResult.fail(ACTION_OPEN_APP, "Açılacak uygulama adı belirtilmedi.");
        }
        PackageManager pm = context.getPackageManager();
        if (pm == null) {
            return ActionResult.fail(ACTION_OPEN_APP, "Uygulama yöneticisine erişilemedi.");
        }

        if (!pkg.isEmpty()) {
            Intent direct = pm.getLaunchIntentForPackage(pkg);
            if (direct != null) {
                direct.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
                try {
                    context.startActivity(direct);
                    return ActionResult.ok(ACTION_OPEN_APP, (query.isEmpty() ? pkg : query) + " açıldı.");
                } catch (RuntimeException ignored) {
                }
            }
        }

        List<AppMatcher.App> launchable = listLaunchableApps(pm);
        AppMatcher.App matched = findBestLaunchableApp(query, pkg, launchable);
        if (matched == null) {
            String target = !query.isEmpty() ? query : pkg;
            return ActionResult.fail(ACTION_OPEN_APP, target + " uygulaması telefonda bulunamadı.");
        }
        Intent launch = pm.getLaunchIntentForPackage(matched.packageName);
        if (launch == null) {
            return ActionResult.fail(ACTION_OPEN_APP, matched.label + " başlatılamadı.");
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        try {
            context.startActivity(launch);
            String label = matched.label.isEmpty() ? matched.packageName : matched.label;
            return ActionResult.ok(ACTION_OPEN_APP, label + " açıldı.");
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_OPEN_APP, matched.label + " açılamadı.");
        }
    }

    private static List<AppMatcher.App> listLaunchableApps(PackageManager pm) {
        Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> resolved = pm.queryIntentActivities(main, 0);
        if (resolved == null || resolved.isEmpty()) return Collections.emptyList();
        List<AppMatcher.App> apps = new ArrayList<>(resolved.size());
        Set<String> seenPackages = new LinkedHashSet<>();
        for (ResolveInfo info : resolved) {
            if (info == null || info.activityInfo == null || info.activityInfo.packageName == null) continue;
            String pkg = info.activityInfo.packageName;
            if (!seenPackages.add(pkg)) continue;
            CharSequence labelSeq = info.loadLabel(pm);
            String label = labelSeq != null ? labelSeq.toString().trim() : pkg;
            apps.add(new AppMatcher.App(label, pkg));
        }
        return apps;
    }

    // ── 2. Kişi / Numara Çevirme (`dial_contact`) — YALNIZCA ACTION_DIAL ──────

    /** Telefon numarasından yalnız güvenli çevirme karakterlerini bırakır (JUnit test edilebilir). */
    public static String sanitizePhoneNumber(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder(raw.length());
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if ((c >= '0' && c <= '9') || c == '*' || c == '#' || (c == '+' && sb.length() == 0)) {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    public static boolean looksLikePhoneNumber(String raw) {
        String clean = sanitizePhoneNumber(raw);
        int digits = 0;
        for (int i = 0; i < clean.length(); i++) {
            char c = clean.charAt(i);
            if (c >= '0' && c <= '9') digits++;
        }
        return digits >= 3;
    }

    /** `dial_contact` parametrelerinden kişi adı ve temiz telefon numarasını çıkarır (JUnit test edilebilir). */
    public static final class DialTarget {
        public final String phoneNumber;
        public final String contactName;

        public DialTarget(String phoneNumber, String contactName) {
            this.phoneNumber = phoneNumber == null ? "" : phoneNumber;
            this.contactName = contactName == null ? "" : contactName;
        }
    }

    public static DialTarget resolveDialTarget(ClientAction action) {
        if (action == null) return new DialTarget("", "");
        String rawPhone = action.optString("phone", "phoneNumber", "number");
        String contactName = action.optString("contact", "name", "target", "query");
        String rawTarget = action.optString("target");

        String dialNumber = sanitizePhoneNumber(rawPhone);
        if (!looksLikePhoneNumber(dialNumber) && looksLikePhoneNumber(contactName)) {
            dialNumber = sanitizePhoneNumber(contactName);
        }
        if (!looksLikePhoneNumber(dialNumber) && looksLikePhoneNumber(rawTarget)) {
            dialNumber = sanitizePhoneNumber(rawTarget);
        }
        return new DialTarget(dialNumber, contactName);
    }

    private static ActionResult executeDialContact(Context context, ClientAction action) {
        DialTarget resolved = resolveDialTarget(action);
        String dialNumber = resolved.phoneNumber;
        String contactName = resolved.contactName;

        String displayLabel = contactName;
        if (!looksLikePhoneNumber(dialNumber)) {
            if (contactName.isEmpty()) {
                return ActionResult.fail(ACTION_DIAL_CONTACT, "Aranacak kişi veya telefon numarası belirtilmedi.");
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS)
                    != PackageManager.PERMISSION_GRANTED) {
                return ActionResult.permissionNeeded(
                        ACTION_DIAL_CONTACT,
                        "Rehberde kişi aramak için Kişiler izni gerekli; doğrudan numara da söyleyebilirsin.",
                        "contacts");
            }
            ContactMatch found = lookupContactByName(context, contactName);
            if (found == null || !looksLikePhoneNumber(found.number)) {
                return ActionResult.fail(ACTION_DIAL_CONTACT, contactName + " rehberde bulunamadı.");
            }
            dialNumber = sanitizePhoneNumber(found.number);
            displayLabel = !found.displayName.isEmpty() ? found.displayName : contactName;
        }

        // GÜVENLİK: ASLA ACTION_CALL kullanma; yalnızca ACTION_DIAL ile kullanıcı onaylı çeviriciyi aç!
        Intent dialIntent = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(dialNumber)))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(dialIntent);
            String who = !displayLabel.isEmpty() ? displayLabel : dialNumber;
            return ActionResult.ok(ACTION_DIAL_CONTACT, who + " için arama ekranı açıldı.");
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_DIAL_CONTACT, "Arama ekranı açılamadı.");
        }
    }

    private static final class ContactMatch {
        final String displayName;
        final String number;

        ContactMatch(String displayName, String number) {
            this.displayName = displayName;
            this.number = number;
        }
    }

    private static ContactMatch lookupContactByName(Context context, String query) {
        String normQuery = AppMatcher.normalize(query);
        if (normQuery.isEmpty()) return null;
        String[] projection = new String[]{
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            ContactsContract.CommonDataKinds.Phone.NUMBER
        };
        Cursor cursor = null;
        try {
            cursor = context.getContentResolver().query(
                    ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                    projection,
                    null,
                    null,
                    null);
            if (cursor == null) return null;
            int nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME);
            int numIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER);
            ContactMatch best = null;
            int bestScore = 0;
            while (cursor.moveToNext()) {
                String name = nameIdx >= 0 ? cursor.getString(nameIdx) : "";
                String num = numIdx >= 0 ? cursor.getString(numIdx) : "";
                if (name == null || num == null) continue;
                String normName = AppMatcher.normalize(name);
                if (normName.isEmpty()) continue;
                int score = scoreContactName(normQuery, normName);
                if (score > bestScore) {
                    bestScore = score;
                    best = new ContactMatch(name.trim(), num.trim());
                    if (score == 100) break;
                }
            }
            return bestScore >= 60 ? best : null;
        } catch (RuntimeException ignored) {
            return null;
        } finally {
            if (cursor != null) {
                try {
                    cursor.close();
                } catch (RuntimeException ignored) {
                }
            }
        }
    }

    static int scoreContactName(String normQuery, String normName) {
        if (normQuery.isEmpty() || normName.isEmpty()) return 0;
        if (normName.equals(normQuery)) return 100;
        if (normName.startsWith(normQuery)) return 85;
        if ((" " + normName).contains(" " + normQuery)) return 75;
        if (normName.contains(normQuery)) return 65;
        return 0;
    }

    // ── 3. Alarm & Zamanlayıcı (`set_alarm` / `set_timer`) ────────────────────

    /** `"07:30"`, `"7.30"` veya `{hour, minute}` parametrelerinden `[saat, dakika]` çıkarır. */
    public static int[] parseAlarmHourMinute(ClientAction action) {
        if (action == null) return null;
        Integer hour = action.optInt("hour", "hours");
        Integer minute = action.optInt("minute", "minutes");
        if (hour == null) {
            String time = action.optString("time", "at");
            if (!time.isEmpty()) {
                String normalized = time.replace('.', ':').trim();
                String[] parts = normalized.split(":");
                try {
                    if (parts.length >= 1) {
                        hour = Integer.parseInt(parts[0].replaceAll("[^0-9]", ""));
                    }
                    if (parts.length >= 2 && !parts[1].replaceAll("[^0-9]", "").isEmpty()) {
                        minute = Integer.parseInt(parts[1].replaceAll("[^0-9]", ""));
                    }
                } catch (NumberFormatException ignored) {
                    return null;
                }
            }
        }
        if (hour == null) return null;
        int h = hour;
        int m = minute != null ? minute : 0;
        if (h < 0 || h > 23 || m < 0 || m > 59) return null;
        return new int[]{h, m};
    }

    /** Zamanlayıcı süresini saniye cinsinden hesaplar (`1..86400`, geçersizse `<= 0`). */
    public static int resolveTimerSeconds(ClientAction action) {
        if (action == null) return 0;
        Integer durationSeconds = action.optInt("durationSeconds");
        if (durationSeconds != null && durationSeconds > 0) {
            return (int) Math.min(86_400L, durationSeconds.longValue());
        }
        Integer seconds = action.optInt("seconds", "length");
        Integer minutes = action.optInt("minutes", "durationMinutes");
        Integer hours = action.optInt("hours", "durationHours");
        if ((hours == null || hours <= 0)
                && minutes != null && minutes > 0
                && seconds != null && seconds >= 60
                && seconds.longValue() >= minutes.longValue() * 60L) {
            return (int) Math.min(86_400L, seconds.longValue());
        }
        long total = 0L;
        if (hours != null && hours > 0) total += hours * 3600L;
        if (minutes != null && minutes > 0) total += minutes * 60L;
        if (seconds != null && seconds > 0) total += seconds;
        if (total <= 0L) return 0;
        return (int) Math.min(86_400L, total);
    }

    private static ActionResult executeSetAlarm(Context context, ClientAction action) {
        int[] hm = parseAlarmHourMinute(action);
        if (hm == null) {
            return ActionResult.fail(ACTION_SET_ALARM, "Alarm için geçerli bir saat belirtilmedi.");
        }
        String label = action.optString("message", "label", "title");
        Boolean skipUi = action.optBoolean("skipUi");

        Intent intent = new Intent(AlarmClock.ACTION_SET_ALARM)
                .putExtra(AlarmClock.EXTRA_HOUR, hm[0])
                .putExtra(AlarmClock.EXTRA_MINUTES, hm[1])
                .putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi != null && skipUi)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (!label.isEmpty()) {
            intent.putExtra(AlarmClock.EXTRA_MESSAGE, label);
        }
        try {
            context.startActivity(intent);
            String formatted = String.format(Locale.ROOT, "%02d:%02d", hm[0], hm[1]);
            return ActionResult.ok(ACTION_SET_ALARM, formatted + " için alarm kuruldu.");
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_SET_ALARM, "Saat uygulaması alarm isteğini açamadı.");
        }
    }

    private static ActionResult executeSetTimer(Context context, ClientAction action) {
        int totalSeconds = resolveTimerSeconds(action);
        if (totalSeconds <= 0) {
            return ActionResult.fail(ACTION_SET_TIMER, "Zamanlayıcı için geçerli bir süre belirtilmedi.");
        }
        String label = action.optString("message", "label", "title");
        Boolean skipUi = action.optBoolean("skipUi");
        boolean shouldSkipUi = skipUi == null || skipUi;

        Intent intent = new Intent(AlarmClock.ACTION_SET_TIMER)
                .putExtra(AlarmClock.EXTRA_LENGTH, totalSeconds)
                .putExtra(AlarmClock.EXTRA_SKIP_UI, shouldSkipUi)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (!label.isEmpty()) {
            intent.putExtra(AlarmClock.EXTRA_MESSAGE, label);
        }
        try {
            context.startActivity(intent);
            return ActionResult.ok(ACTION_SET_TIMER, formatDurationTr(totalSeconds) + " için zamanlayıcı başlatıldı.");
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_SET_TIMER, "Zamanlayıcı başlatılamadı.");
        }
    }

    static String formatDurationTr(int totalSeconds) {
        int h = totalSeconds / 3600;
        int m = (totalSeconds % 3600) / 60;
        int s = totalSeconds % 60;
        StringBuilder sb = new StringBuilder();
        if (h > 0) sb.append(h).append(" saat");
        if (m > 0) {
            if (sb.length() > 0) sb.append(' ');
            sb.append(m).append(" dakika");
        }
        if (s > 0 || sb.length() == 0) {
            if (sb.length() > 0) sb.append(' ');
            sb.append(s).append(" saniye");
        }
        return sb.toString();
    }

    // ── 4. Navigasyon (`navigate`) ────────────────────────────────────────────

    /** Google Maps navigasyon URI'sini güvenli biçimde üretir (JUnit test edilebilir). */
    public static String buildNavigationUriString(String destination, String rawMode) {
        String cleanDest = destination == null ? "" : destination.trim();
        if (cleanDest.isEmpty()) return "";
        String encoded = urlEncodeQuery(cleanDest);
        String mode = normalizeNavigationMode(rawMode);
        return mode.isEmpty()
                ? "google.navigation:q=" + encoded
                : "google.navigation:q=" + encoded + "&mode=" + mode;
    }

    static String normalizeNavigationMode(String rawMode) {
        if (rawMode == null) return "";
        String lower = AppMatcher.normalize(rawMode);
        if ("w".equals(lower) || "walk".equals(lower) || "walking".equals(lower) || "yuruyus".equals(lower)) {
            return "w";
        }
        if ("b".equals(lower) || "bike".equals(lower) || "bicycling".equals(lower) || "bisiklet".equals(lower)) {
            return "b";
        }
        if ("l".equals(lower) || "two wheeler".equals(lower) || "motor".equals(lower)) {
            return "l";
        }
        if ("d".equals(lower) || "drive".equals(lower) || "driving".equals(lower) || "arac".equals(lower)) {
            return "d";
        }
        return "";
    }

    private static String urlEncodeQuery(String value) {
        try {
            return java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20");
        } catch (Exception ignored) {
            return value.replace(" ", "%20");
        }
    }

    private static ActionResult executeNavigate(Context context, ClientAction action) {
        String destination = action.optString("destination", "query", "address", "place", "q");
        if (destination.isEmpty()) {
            return ActionResult.fail(ACTION_NAVIGATE, "Navigasyon için hedef adres belirtilmedi.");
        }
        String mode = action.optString("mode", "travelMode");
        String navUri = buildNavigationUriString(destination, mode);

        Intent mapsIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(navUri))
                .setPackage("com.google.android.apps.maps")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(mapsIntent);
            return ActionResult.ok(ACTION_NAVIGATE, destination + " için navigasyon başlatıldı.");
        } catch (RuntimeException mapsMissing) {
            Intent fallback = new Intent(
                    Intent.ACTION_VIEW,
                    Uri.parse("geo:0,0?q=" + Uri.encode(destination)))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(fallback);
                return ActionResult.ok(ACTION_NAVIGATE, destination + " haritada açıldı.");
            } catch (RuntimeException error) {
                return ActionResult.fail(ACTION_NAVIGATE, "Harita veya navigasyon uygulaması bulunamadı.");
            }
        }
    }

    // ── 5. Cihaz Kontrolü (`device_control`) ──────────────────────────────────

    /** Cihaz kontrol alt komutunu standart anahtara çevirir (JUnit test edilebilir). */
    public static String normalizeDeviceControlCommand(ClientAction action) {
        if (action == null) return "";
        String settingKey = action.optString("setting", "control", "command", "target");
        String actionKey = action.optString("action");
        String raw = AppMatcher.normalize(!settingKey.isEmpty() ? settingKey : actionKey);
        String valRaw = action.optString("value", "state", "direction");
        if (valRaw.isEmpty() && !settingKey.isEmpty() && !actionKey.isEmpty()) {
            valRaw = actionKey;
        }
        String val = AppMatcher.normalize(valRaw);
        Boolean enabled = action.optBoolean("enabled", "on", "state", "value");

        if (raw.contains("fener") || raw.contains("flashlight") || raw.contains("torch")) {
            return "flashlight";
        }
        if (raw.contains("dnd") || raw.contains("disturb") || raw.contains("rahatsiz")) {
            return "dnd";
        }
        if (raw.contains("brightness") || raw.contains("parlaklik") || raw.contains("isik")) {
            String combined = (raw + " " + val).trim();
            if (combined.contains("up") || combined.contains("artir") || combined.contains("arttir")
                    || combined.contains("yukselt") || combined.contains("increase")
                    || combined.contains("high") || combined.contains("max")
                    || combined.contains("ac")) {
                return "brightness_up";
            }
            if (combined.contains("down") || combined.contains("kis") || combined.contains("azalt")
                    || combined.contains("dusur") || combined.contains("decrease")
                    || combined.contains("low") || combined.contains("min")
                    || combined.contains("kapat")) {
                return "brightness_down";
            }
            return "brightness";
        }
        if (raw.contains("media") || raw.contains("medya") || raw.contains("muzik") || raw.contains("music")
                || raw.equals("play") || raw.equals("pause") || raw.equals("play pause")
                || raw.equals("oynat") || raw.equals("duraklat") || raw.equals("durdur")
                || raw.equals("next") || raw.equals("sonraki")
                || raw.equals("prev") || raw.equals("previous") || raw.equals("onceki")) {
            String combined = (raw + " " + val).trim();
            if (combined.contains("toggle")
                    || (combined.contains("play") && combined.contains("pause"))) {
                return "media_toggle";
            }
            if (combined.contains("next") || combined.contains("sonraki") || combined.contains("ileri")) {
                return "media_next";
            }
            if (combined.contains("prev") || combined.contains("onceki") || combined.contains("geri")) {
                return "media_prev";
            }
            if (combined.contains("pause") || combined.contains("duraklat") || combined.contains("durdur")
                    || combined.contains("stop")) {
                return "media_pause";
            }
            if (combined.contains("play") || combined.contains("oynat") || combined.contains("devam")
                    || combined.contains("resume")) {
                return "media_play";
            }
            if (Boolean.FALSE.equals(enabled)) {
                return "media_pause";
            }
            if (Boolean.TRUE.equals(enabled)) {
                return "media_play";
            }
            return "media_toggle";
        }
        if (raw.contains("volume") || raw.contains("ses") || raw.contains("mute") || raw.contains("sessiz")) {
            String combined = (raw + " " + val).trim();
            if (combined.contains("mute") || combined.contains("sessiz")
                    || combined.equals("volume off") || combined.equals("ses off")
                    || combined.contains("kapat")) {
                return "volume_mute";
            }
            if (combined.contains("up") || combined.contains("artir") || combined.contains("arttir")
                    || combined.contains("yukselt") || combined.contains("increase")
                    || combined.contains("raise") || combined.contains("higher")
                    || combined.contains("louder") || combined.contains("ac")) {
                return "volume_up";
            }
            if (combined.contains("down") || combined.contains("kis") || combined.contains("azalt")
                    || combined.contains("dusur") || combined.contains("decrease")
                    || combined.contains("lower") || combined.contains("quieter")) {
                return "volume_down";
            }
            if (Boolean.FALSE.equals(enabled)) {
                return "volume_mute";
            }
            if (Boolean.TRUE.equals(enabled)) {
                return "volume_up";
            }
        }
        return raw;
    }

    private static ActionResult executeDeviceControl(Context context, ClientAction action) {
        String cmd = normalizeDeviceControlCommand(action);
        switch (cmd) {
            case "flashlight":
                return executeFlashlight(context, action);
            case "brightness":
            case "brightness_up":
            case "brightness_down":
                return executeBrightness(context, action, cmd);
            case "media_toggle":
                return dispatchMediaKey(context, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, "Medya oynat/duraklat gönderildi.");
            case "media_play":
                return dispatchMediaKey(context, KeyEvent.KEYCODE_MEDIA_PLAY, "Medya oynatılıyor.");
            case "media_pause":
                return dispatchMediaKey(context, KeyEvent.KEYCODE_MEDIA_PAUSE, "Medya duraklatıldı.");
            case "media_next":
                return dispatchMediaKey(context, KeyEvent.KEYCODE_MEDIA_NEXT, "Sonraki parçaya geçildi.");
            case "media_prev":
                return dispatchMediaKey(context, KeyEvent.KEYCODE_MEDIA_PREVIOUS, "Önceki parçaya geçildi.");
            case "volume_up":
                return adjustVolume(context, AudioManager.ADJUST_RAISE, "Ses artırıldı.");
            case "volume_down":
                return adjustVolume(context, AudioManager.ADJUST_LOWER, "Ses kısıldı.");
            case "volume_mute":
                return adjustVolume(context, AudioManager.ADJUST_TOGGLE_MUTE, "Ses sessize alma durumu değiştirildi.");
            case "dnd":
                return executeDnd(context, action);
            default:
                return ActionResult.fail(ACTION_DEVICE_CONTROL, "Bilinmeyen cihaz kontrol komutu.");
        }
    }

    private static ActionResult executeBrightness(Context context, ClientAction action, String cmd) {
        boolean canWrite = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.System.canWrite(context);
        if (!canWrite) {
            try {
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_WRITE_SETTINGS,
                        Uri.parse("package:" + context.getPackageName()))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(settingsIntent);
            } catch (RuntimeException ignored) {
                try {
                    context.startActivity(new Intent(Settings.ACTION_DISPLAY_SETTINGS)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                } catch (RuntimeException ignoredFallback) {
                }
            }
            return ActionResult.permissionNeeded(
                    ACTION_DEVICE_CONTROL,
                    "Ekran parlaklığını değiştirmek için Sistem Ayarlarını Değiştirme izni gerekli; ayar ekranını açtım.",
                    "write_settings");
        }
        try {
            int current = Settings.System.getInt(
                    context.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, 128);
            Integer explicitNum = action.optInt("value", "level", "percent");
            Boolean explicitBool = action.optBoolean("enabled", "on", "state", "value");
            int target;
            if (explicitNum != null) {
                int rawNum = explicitNum;
                target = (rawNum >= 0 && rawNum <= 100)
                        ? Math.round(rawNum * 255f / 100f)
                        : Math.max(10, Math.min(255, rawNum));
                target = Math.max(10, Math.min(255, target));
            } else if ("brightness_up".equals(cmd)) {
                target = Math.min(255, current + 64);
            } else if ("brightness_down".equals(cmd)) {
                target = Math.max(10, current - 64);
            } else if (Boolean.TRUE.equals(explicitBool)) {
                target = 230;
            } else if (Boolean.FALSE.equals(explicitBool)) {
                target = 30;
            } else {
                target = current >= 128 ? 64 : 204;
            }
            Settings.System.putInt(
                    context.getContentResolver(),
                    Settings.System.SCREEN_BRIGHTNESS_MODE,
                    Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL);
            Settings.System.putInt(
                    context.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, target);
            int pct = Math.round(target * 100f / 255f);
            return ActionResult.ok(ACTION_DEVICE_CONTROL, "Ekran parlaklığı %" + pct + " olarak ayarlandı.");
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Ekran parlaklığı değiştirilemedi.");
        }
    }

    private static ActionResult executeFlashlight(Context context, ClientAction action) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Bu Android sürümünde el feneri kontrolü desteklenmiyor.");
        }
        CameraManager cm = (CameraManager) context.getSystemService(Context.CAMERA_SERVICE);
        if (cm == null) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Kamera servisine ulaşılamadı.");
        }
        try {
            String targetCameraId = null;
            for (String id : cm.getCameraIdList()) {
                CameraCharacteristics chars = cm.getCameraCharacteristics(id);
                Boolean hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
                Integer facing = chars.get(CameraCharacteristics.LENS_FACING);
                if (Boolean.TRUE.equals(hasFlash)) {
                    targetCameraId = id;
                    if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) {
                        break;
                    }
                }
            }
            if (targetCameraId == null) {
                return ActionResult.fail(ACTION_DEVICE_CONTROL, "Bu cihazda el feneri bulunamadı.");
            }
            Boolean explicit = action.optBoolean("enabled", "on", "state", "value");
            boolean nextState = explicit != null ? explicit : !flashlightOn;
            cm.setTorchMode(targetCameraId, nextState);
            flashlightOn = nextState;
            return ActionResult.ok(
                    ACTION_DEVICE_CONTROL, nextState ? "El feneri açıldı." : "El feneri kapatıldı.");
        } catch (Exception error) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "El feneri değiştirilemedi.");
        }
    }

    private static ActionResult dispatchMediaKey(Context context, int keyCode, String okMessage) {
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Ses servisine erişilemedi.");
        }
        try {
            long now = SystemClock.uptimeMillis();
            am.dispatchMediaKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0));
            am.dispatchMediaKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0));
            return ActionResult.ok(ACTION_DEVICE_CONTROL, okMessage);
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Medya komutu gönderilemedi.");
        }
    }

    private static ActionResult adjustVolume(Context context, int direction, String okMessage) {
        AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Ses servisine erişilemedi.");
        }
        try {
            am.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, AudioManager.FLAG_SHOW_UI);
            return ActionResult.ok(ACTION_DEVICE_CONTROL, okMessage);
        } catch (RuntimeException error) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Ses düzeyi değiştirilemedi.");
        }
    }

    private static ActionResult executeDnd(Context context, ClientAction action) {
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            return ActionResult.fail(ACTION_DEVICE_CONTROL, "Bildirim servisine ulaşılamadı.");
        }
        int currentFilter = nm.getCurrentInterruptionFilter();
        boolean currentlyOn = currentFilter != NotificationManager.INTERRUPTION_FILTER_ALL
                && currentFilter != NotificationManager.INTERRUPTION_FILTER_UNKNOWN;
        Boolean requested = action.optBoolean("enabled", "on", "state", "value");
        String valStr = AppMatcher.normalize(action.optString("value", "state", "action"));
        if (requested == null && ("status".equals(valStr) || "durum".equals(valStr))) {
            return ActionResult.ok(
                    ACTION_DEVICE_CONTROL,
                    currentlyOn ? "Rahatsız Etme modu şu an açık." : "Rahatsız Etme modu şu an kapalı.");
        }
        if (nm.isNotificationPolicyAccessGranted()) {
            boolean nextOn = requested != null ? requested : !currentlyOn;
            try {
                nm.setInterruptionFilter(nextOn
                        ? NotificationManager.INTERRUPTION_FILTER_PRIORITY
                        : NotificationManager.INTERRUPTION_FILTER_ALL);
                return ActionResult.ok(
                        ACTION_DEVICE_CONTROL,
                        nextOn ? "Rahatsız Etme modu açıldı." : "Rahatsız Etme modu kapatıldı.");
            } catch (SecurityException ignored) {
            }
        }
        try {
            Intent dndSettings = new Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(dndSettings);
            return ActionResult.permissionNeeded(
                    ACTION_DEVICE_CONTROL,
                    (currentlyOn ? "Rahatsız Etme şu an açık. " : "Rahatsız Etme şu an kapalı. ")
                            + "Değiştirmek için Rahatsız Etme erişim ayarını açtım.",
                    "dnd");
        } catch (RuntimeException ignored) {
            return ActionResult.fail(
                    ACTION_DEVICE_CONTROL,
                    currentlyOn ? "Rahatsız Etme şu an açık; ayarlardan değiştirebilirsin."
                            : "Rahatsız Etme şu an kapalı; ayarlardan açabilirsin.");
        }
    }

    // ── 6. Bildirimleri Okuma (`read_notifications`) ──────────────────────────

    private static ActionResult executeReadNotifications(Context context) {
        if (!HeySovraNotificationListener.isEnabled(context)) {
            return ActionResult.permissionNeeded(
                    ACTION_READ_NOTIFICATIONS,
                    "Bildirimleri okuyabilmek için Android Ayarlar'dan Sovra için Bildirim Erişimi iznini açmalısın.",
                    "notification_listener");
        }
        List<HeySovraNotificationListener.NotificationItem> items =
                HeySovraNotificationListener.readActiveNotifications(context, 6);
        String summary = HeySovraNotificationListener.formatNotificationSummary(items);
        return ActionResult.ok(ACTION_READ_NOTIFICATIONS, summary);
    }
}
