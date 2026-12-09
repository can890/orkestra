package app.orkestra.watch.update;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.net.ConnectivityManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;
import app.orkestra.watch.service.WatchSessionHub;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/**
 * Saatin kendi kendini güncellemesi: GitHub'daki "sovra-watch-channel" yayınındaki kanal dosyasını
 * düzenli kontrol eder, daha yeni sürüm varsa (şarjdayken veya ölçümsüz ağdayken) indirir,
 * SHA-256 ile doğrular ve saat ekranı açıkken, sesli oturum yokken sessizce kurar. Android ayrıca
 * imzanın kurulu uygulamayla aynı olduğunu denetler; farklı imzalı paket kurulamaz.
 */
public final class WatchSelfUpdater {
    private static final String TAG = "SovraWatchUpdate";
    public static final String CHANNEL_URL =
            "https://github.com/can890/orkestra/releases/download/sovra-watch-channel/stable.json";
    private static final String ALLOWED_DOWNLOAD_PREFIX =
            "https://github.com/can890/orkestra/releases/download/sovra-watch-channel/";
    private static final String PREFS = "sovra_watch_update";
    private static final String KEY_LAST_CHECK = "lastCheckAt";
    private static final String KEY_PENDING_PATH = "pendingApkPath";
    private static final String KEY_PENDING_CODE = "pendingVersionCode";
    private static final String KEY_PENDING_NAME = "pendingVersionName";
    private static final long CHECK_INTERVAL_MS = 3 * 60 * 60_000L;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final long MAX_APK_BYTES = 150L * 1024 * 1024;
    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);
    private static final AtomicBoolean INSTALLING = new AtomicBoolean(false);

    private WatchSelfUpdater() {}

    /** Kanal bilgisi. */
    static final class Manifest {
        final long versionCode;
        final String versionName;
        final String url;
        final String sha256;
        final long size;

        Manifest(long versionCode, String versionName, String url, String sha256, long size) {
            this.versionCode = versionCode;
            this.versionName = versionName;
            this.url = url;
            this.sha256 = sha256;
            this.size = size;
        }
    }

    /** Kanal JSON'unu ayrıştırır; eksik/şüpheli alan varsa {@code null}. */
    static Manifest parseManifest(String json) {
        try {
            JSONObject o = new JSONObject(json);
            long code = o.optLong("versionCode", -1);
            String name = o.optString("versionName", "");
            String url = o.optString("url", "");
            String sha = o.optString("sha256", "").toLowerCase(java.util.Locale.ROOT);
            long size = o.optLong("size", -1);
            if (code <= 0 || !url.startsWith(ALLOWED_DOWNLOAD_PREFIX) || !sha.matches("[0-9a-f]{64}")
                    || size <= 0 || size > MAX_APK_BYTES) {
                return null;
            }
            return new Manifest(code, name, url, sha, size);
        } catch (Exception error) {
            return null;
        }
    }

    /** Arka planda kontrol eder; {@code force} değilse en çok 3 saatte bir ağa çıkar. */
    public static void maybeCheckAsync(Context context, boolean force) {
        if (context == null) return;
        final Context app = context.getApplicationContext();
        SharedPreferences prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long now = System.currentTimeMillis();
        if (!force && now - prefs.getLong(KEY_LAST_CHECK, 0L) < CHECK_INTERVAL_MS) {
            tryInstallPending(app);
            return;
        }
        if (!RUNNING.compareAndSet(false, true)) return;
        Thread t = new Thread(() -> {
            try {
                checkAndDownload(app, force);
            } catch (Throwable error) {
                Log.w(TAG, "Update check failed: " + error);
            } finally {
                RUNNING.set(false);
            }
            tryInstallPending(app);
        }, "sovra-watch-update");
        t.setDaemon(true);
        t.setPriority(Thread.MIN_PRIORITY);
        t.start();
    }

    private static void checkAndDownload(Context app, boolean force) throws Exception {
        SharedPreferences prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        // Önbellek kırıcı: GitHub/CDN eski (ör. "bulunamadı") cevabı saklayabiliyor.
        String channelUrl = CHANNEL_URL + "?t=" + System.currentTimeMillis();
        Manifest manifest = parseManifest(new String(fetch(channelUrl, 256 * 1024), "UTF-8"));
        prefs.edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply();
        if (manifest == null) {
            Log.w(TAG, "Channel manifest missing or invalid");
            return;
        }
        long installed = installedVersionCode(app);
        if (manifest.versionCode <= installed) {
            Log.i(TAG, "Up to date installed=" + installed + " channel=" + manifest.versionCode);
            clearPending(app);
            return;
        }
        File target = new File(app.getCacheDir(), "sovra-watch-" + manifest.versionCode + ".apk");
        if (target.isFile() && target.length() == manifest.size && manifest.sha256.equals(sha256(target))) {
            markPending(app, target, manifest);
            return;
        }
        if (!force && !isChargingOrUnmetered(app)) {
            Log.i(TAG, "Update " + manifest.versionName + " waits for charging or Wi-Fi");
            return;
        }
        Log.i(TAG, "Downloading update " + manifest.versionName + " (" + manifest.size + " bytes)");
        File part = new File(target.getPath() + ".part");
        download(manifest.url, part, manifest.size);
        String actual = sha256(part);
        if (!manifest.sha256.equals(actual)) {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            throw new IOException("SHA-256 uyuşmuyor");
        }
        if (!part.renameTo(target)) throw new IOException("APK taşınamadı");
        cleanupOldApks(app, target);
        markPending(app, target, manifest);
        Log.i(TAG, "Update " + manifest.versionName + " downloaded and verified");
    }

    /** İndirilmiş güncelleme varsa ve saat uygunsa (ekran açık, sesli oturum yok) kurar. */
    public static void tryInstallPending(Context context) {
        if (context == null) return;
        Context app = context.getApplicationContext();
        SharedPreferences prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(KEY_PENDING_PATH, "");
        long code = prefs.getLong(KEY_PENDING_CODE, 0L);
        if (path.isEmpty() || code <= installedVersionCode(app)) {
            if (!path.isEmpty()) clearPending(app);
            return;
        }
        File apk = new File(path);
        if (!apk.isFile()) {
            clearPending(app);
            return;
        }
        if (!isScreenOn(app) || isVoiceSessionActive()) return;
        if (!INSTALLING.compareAndSet(false, true)) return;
        Thread t = new Thread(() -> {
            try {
                Log.i(TAG, "Installing update " + prefs.getString(KEY_PENDING_NAME, "") + " silently");
                install(app, apk);
            } catch (Throwable error) {
                Log.w(TAG, "Install failed: " + error);
            } finally {
                INSTALLING.set(false);
            }
        }, "sovra-watch-install");
        t.setDaemon(true);
        t.start();
    }

    private static void install(Context app, File apk) throws IOException {
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(app.getPackageName());
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= 31) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        int sessionId = installer.createSession(params);
        try (PackageInstaller.Session session = installer.openSession(sessionId)) {
            try (InputStream in = new FileInputStream(apk);
                    OutputStream out = session.openWrite("sovra-watch.apk", 0, apk.length())) {
                byte[] buf = new byte[256 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                session.fsync(out);
            }
            Intent result = new Intent(app, WatchUpdateResultReceiver.class);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT
                    | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent pi = PendingIntent.getBroadcast(app, sessionId, result, flags);
            session.commit(pi.getIntentSender());
        }
    }

    static long installedVersionCode(Context app) {
        try {
            PackageInfo info = app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
        } catch (Exception error) {
            return Long.MAX_VALUE;
        }
    }

    private static boolean isScreenOn(Context app) {
        PowerManager pm = (PowerManager) app.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isInteractive();
    }

    private static boolean isVoiceSessionActive() {
        WatchSessionHub.Phase phase = WatchSessionHub.getSnapshot().phase;
        return phase == WatchSessionHub.Phase.LISTENING
                || phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN
                || phase == WatchSessionHub.Phase.THINKING
                || phase == WatchSessionHub.Phase.SPEAKING;
    }

    private static boolean isChargingOrUnmetered(Context app) {
        BatteryManager bm = (BatteryManager) app.getSystemService(Context.BATTERY_SERVICE);
        if (bm != null && bm.isCharging()) return true;
        ConnectivityManager cm = (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
        return cm != null && cm.getActiveNetwork() != null && !cm.isActiveNetworkMetered();
    }

    private static void markPending(Context app, File apk, Manifest manifest) {
        app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_PENDING_PATH, apk.getAbsolutePath())
                .putLong(KEY_PENDING_CODE, manifest.versionCode)
                .putString(KEY_PENDING_NAME, manifest.versionName)
                .apply();
    }

    static void clearPending(Context app) {
        SharedPreferences prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(KEY_PENDING_PATH, "");
        if (!path.isEmpty()) {
            //noinspection ResultOfMethodCallIgnored
            new File(path).delete();
        }
        prefs.edit().remove(KEY_PENDING_PATH).remove(KEY_PENDING_CODE).remove(KEY_PENDING_NAME).apply();
        cleanupOldApks(app, null);
    }

    private static void cleanupOldApks(Context app, File keep) {
        File[] files = app.getCacheDir().listFiles((dir, name) -> name.startsWith("sovra-watch-"));
        if (files == null) return;
        for (File f : files) {
            if (keep == null || !f.equals(keep)) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static HttpURLConnection open(String startUrl) throws IOException {
        URL url = new URL(startUrl);
        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", "Sovra-WearOS-Updater");
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) throw new IOException("Yönlendirme yok");
                url = new URL(url, location);
                if (!"https".equals(url.getProtocol())) throw new IOException("Güvensiz yönlendirme");
                continue;
            }
            if (code != HttpURLConnection.HTTP_OK) {
                conn.disconnect();
                throw new IOException("HTTP " + code);
            }
            return conn;
        }
        throw new IOException("Çok fazla yönlendirme");
    }

    private static byte[] fetch(String url, int maxBytes) throws IOException {
        HttpURLConnection conn = open(url);
        try (InputStream in = conn.getInputStream()) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > maxBytes) throw new IOException("Kanal dosyası çok büyük");
            }
            return out.toByteArray();
        } finally {
            conn.disconnect();
        }
    }

    private static void download(String url, File dest, long expectedSize) throws IOException {
        HttpURLConnection conn = open(url);
        long done = 0;
        try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[128 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                done += n;
                if (done > expectedSize) throw new IOException("Beklenenden büyük indirme");
                out.write(buf, 0, n);
            }
        } finally {
            conn.disconnect();
        }
        if (done != expectedSize) throw new IOException("Eksik indirme " + done + "/" + expectedSize);
    }

    static String sha256(File file) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[256 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format(java.util.Locale.ROOT, "%02x", b));
        return sb.toString();
    }
}
