package app.orkestra.mobile.heysovra;

import android.app.Notification;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * Hey Sovra'nın "bildirimlerimi oku" eylemi için isteğe bağlı Android Bildirim Erişimi servisi.
 * Arka planda bildirim saklamaz veya iletmez; yalnızca kullanıcı açıkça bildirimlerini sorduğunda
 * anlık aktif bildirimleri özetler.
 */
public final class HeySovraNotificationListener extends NotificationListenerService {
    public static final class NotificationItem {
        public final String packageName;
        public final String appName;
        public final String title;
        public final String text;
        public final long postTime;

        public NotificationItem(
                String packageName, String appName, String title, String text, long postTime) {
            this.packageName = packageName == null ? "" : packageName;
            this.appName = appName == null ? "" : appName;
            this.title = title == null ? "" : title.trim();
            this.text = text == null ? "" : text.trim();
            this.postTime = postTime;
        }
    }

    private static volatile HeySovraNotificationListener activeInstance;

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        activeInstance = this;
    }

    @Override
    public void onListenerDisconnected() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onListenerDisconnected();
    }

    @Override
    public void onDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onDestroy();
    }

    public static boolean isConnected() {
        return activeInstance != null;
    }

    public static boolean isEnabled(Context context) {
        if (activeInstance != null) return true;
        if (context == null) return false;
        try {
            String flat = Settings.Secure.getString(
                    context.getContentResolver(), "enabled_notification_listeners");
            if (TextUtils.isEmpty(flat)) return false;
            ComponentName self = new ComponentName(context, HeySovraNotificationListener.class);
            TextUtils.SimpleStringSplitter splitter = new TextUtils.SimpleStringSplitter(':');
            splitter.setString(flat);
            for (String item : splitter) {
                ComponentName parsed = ComponentName.unflattenFromString(item);
                if (self.equals(parsed)) return true;
            }
            return false;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    public static boolean openSettings(Context context) {
        if (context == null) return false;
        try {
            Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
            return true;
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    public static List<NotificationItem> readActiveNotifications(Context context, int maxItems) {
        HeySovraNotificationListener listener = activeInstance;
        if (listener == null) return Collections.emptyList();
        StatusBarNotification[] raw;
        try {
            raw = listener.getActiveNotifications();
        } catch (RuntimeException ignored) {
            return Collections.emptyList();
        }
        if (raw == null || raw.length == 0) return Collections.emptyList();

        List<StatusBarNotification> sorted = new ArrayList<>(Arrays.asList(raw));
        Collections.sort(sorted, Comparator.comparingLong(StatusBarNotification::getPostTime).reversed());

        String ownPackage = context != null ? context.getPackageName() : "";
        PackageManager pm = context != null ? context.getPackageManager() : null;
        int limit = Math.max(1, Math.min(maxItems, 12));
        List<NotificationItem> out = new ArrayList<>();

        for (StatusBarNotification sbn : sorted) {
            if (out.size() >= limit) break;
            if (sbn == null || sbn.isOngoing()) continue;
            String pkg = sbn.getPackageName() == null ? "" : sbn.getPackageName();
            if ("android".equals(pkg) || "com.android.systemui".equals(pkg)) continue;
            Notification notif = sbn.getNotification();
            if (notif == null) continue;
            if ((notif.flags & Notification.FLAG_GROUP_SUMMARY) != 0) continue;
            if ((notif.flags & Notification.FLAG_FOREGROUND_SERVICE) != 0) continue;
            if (!ownPackage.isEmpty() && ownPackage.equals(pkg)
                    && (notif.flags & Notification.FLAG_ONGOING_EVENT) != 0) {
                continue;
            }

            Bundle extras = notif.extras;
            String title = extractCharSeq(extras, Notification.EXTRA_TITLE);
            String text = extractCharSeq(extras, Notification.EXTRA_BIG_TEXT);
            if (text.isEmpty()) {
                text = extractCharSeq(extras, Notification.EXTRA_TEXT);
            }
            if (title.isEmpty() && text.isEmpty()) continue;

            String appName = resolveAppName(pm, pkg);
            out.add(new NotificationItem(
                    pkg,
                    appName,
                    clip(title, 80),
                    clip(text, 140),
                    sbn.getPostTime()));
        }
        return out;
    }

    /** JVM testleri için saf Java özetleyici. */
    public static String formatNotificationSummary(List<NotificationItem> items) {
        if (items == null || items.isEmpty()) {
            return "Şu an okunmamış yeni bildirim görünmüyor.";
        }
        StringBuilder sb = new StringBuilder();
        sb.append(items.size()).append(" bildirim var: ");
        int shown = Math.min(items.size(), 5);
        for (int i = 0; i < shown; i++) {
            NotificationItem item = items.get(i);
            if (i > 0) sb.append(" · ");
            String header = !item.appName.isEmpty() ? item.appName : item.packageName;
            if (!header.isEmpty()) sb.append(header).append(": ");
            if (!item.title.isEmpty() && !item.text.isEmpty()) {
                sb.append(item.title).append(" — ").append(item.text);
            } else if (!item.title.isEmpty()) {
                sb.append(item.title);
            } else {
                sb.append(item.text);
            }
        }
        return sb.toString();
    }

    private static String extractCharSeq(Bundle extras, String key) {
        if (extras == null) return "";
        CharSequence seq = extras.getCharSequence(key);
        return seq == null ? "" : seq.toString().trim();
    }

    private static String resolveAppName(PackageManager pm, String packageName) {
        if (pm == null || packageName == null || packageName.isEmpty()) return "";
        try {
            ApplicationInfo info = pm.getApplicationInfo(packageName, 0);
            CharSequence label = pm.getApplicationLabel(info);
            return label == null ? "" : label.toString().trim();
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String clip(String value, int max) {
        if (value == null) return "";
        String clean = value.replace('\n', ' ').replaceAll("\\s+", " ").trim();
        return clean.length() <= max ? clean : clean.substring(0, Math.max(0, max - 1)) + "…";
    }
}
