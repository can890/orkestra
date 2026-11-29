package app.orkestra.mobile.phonecontrol;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

/**
 * Masaüstünden gelen telefon komutlarını tek tek (sırayla) arka plan iş parçacığında yürütür ve
 * `phoneControl.respond` girdisini üretir (phone-control.md §3.3, §4). Bağlantı okuma iş
 * parçacığını asla bekletmez. Jestler ana iş parçacığından gönderilir, tamamlanması sınırlı süre
 * beklenir.
 */
public final class PhoneControlExecutor {
    /** Kalıcı bildirimdeki "son eylem" için. */
    public interface ActionListener {
        void onAction(String summary);
    }

    static final String ACCESSIBILITY_OFF =
            "Accessibility service is off. Ask the user to enable Sovra in Settings > Accessibility.";
    private static final String CONTROL_OFF =
            "Phone control is turned off on the phone. Ask the user to enable it in Sovra > Settings > Phone control.";
    /** Masaüstü 25 sn bekler; sırada bundan uzun kalan komut artık anlamsızdır. */
    private static final long STALE_MS = 22_000;
    private static final int MAX_QUEUE = 8;
    private static final int MAX_UI_NODES = 2_500;
    private static final int MAX_UI_DEPTH = 80;
    private static final int MAX_APPS = 200;
    private static final int JPEG_QUALITY = 70;
    private static final int TAP_MS = 60;
    private static final int SCREENSHOT_ATTEMPTS = 4;
    private static final long SCREENSHOT_RETRY_MS = 350;
    /** Android 14 sabiti (`ERROR_TAKE_SCREENSHOT_SECURE_WINDOW`); eski SDK'larda da aynı değer. */
    private static final int SCREENSHOT_SECURE_WINDOW = 6;

    private final Context app;
    private final ActionListener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ThreadPoolExecutor worker;
    private final SecureWindowGuard secureWindows = new SecureWindowGuard();

    public PhoneControlExecutor(Context context, ActionListener listener) {
        this.app = context.getApplicationContext();
        this.listener = listener;
        this.worker = new ThreadPoolExecutor(1, 1, 30, TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(MAX_QUEUE), runnable -> {
                    Thread thread = new Thread(runnable, "orkestra-phone-control");
                    thread.setDaemon(true);
                    return thread;
                });
        this.worker.allowCoreThreadTimeOut(true);
    }

    /** Komutu sıraya koyar; sonuç (her durumda tek kez) {@code responder}'a verilir. */
    public void submit(JSONObject event, PhoneControlSession.Responder responder) {
        long receivedAt = SystemClock.elapsedRealtime();
        String id = PhoneCommand.commandId(event);
        if (id == null) return;
        try {
            worker.execute(() -> {
                JSONObject result;
                if (SystemClock.elapsedRealtime() - receivedAt > STALE_MS) {
                    result = PhoneResults.error(id, "Command expired while queued on the phone.");
                } else {
                    try {
                        result = run(event);
                    } catch (Throwable error) {
                        if (error instanceof ThreadDeath) throw (ThreadDeath) error;
                        result = PhoneResults.error(id, "Phone command failed: " + error.getClass().getSimpleName());
                    }
                }
                responder.respond(result);
            });
        } catch (RejectedExecutionException busy) {
            responder.respond(PhoneResults.error(id, "The phone is busy with earlier commands; try again."));
        }
    }

    public void shutdown() {
        worker.shutdownNow();
    }

    JSONObject run(JSONObject event) {
        PhoneCommand command;
        try {
            command = PhoneCommand.parse(event);
        } catch (PhoneCommand.InvalidCommandException invalid) {
            return PhoneResults.error(invalid.id != null ? invalid.id : "", invalid.getMessage());
        }
        if (!PhoneControl.isEnabled(app)) return PhoneResults.error(command.id, CONTROL_OFF);
        if (PhoneCommand.LIST_APPS.equals(command.tool)) {
            notifyAction(command);
            return listApps(command);
        }
        PhoneControlAccessibilityService service = PhoneControlAccessibilityService.instance();
        if (service == null) return PhoneResults.error(command.id, ACCESSIBILITY_OFF);
        if (command.needsUnlockedScreen()) {
            String locked = screenLockError();
            if (locked != null) return PhoneResults.error(command.id, locked);
        }
        // Güvenli pencere görülen uygulamada ekran okunmaz ve girdi verilmez (bkz. SecureWindowGuard).
        if (secureWindows.blocks(command.tool, foregroundPackage(service))) {
            return PhoneResults.error(command.id, SecureWindowGuard.BLOCKED);
        }
        notifyAction(command);
        ScreenScale scale = PhoneControl.currentScale(service);
        switch (command.tool) {
            case PhoneCommand.SCREENSHOT:
                return screenshot(command, service);
            case PhoneCommand.UI_TREE:
                return uiTree(command, service, scale);
            case PhoneCommand.TAP:
                return tap(command, service, scale);
            case PhoneCommand.LONG_PRESS:
                return longPress(command, service, scale);
            case PhoneCommand.SWIPE:
                return swipe(command, service, scale);
            case PhoneCommand.TYPE_TEXT:
                return typeText(command, service);
            case PhoneCommand.PRESS:
                return press(command, service);
            case PhoneCommand.OPEN_APP:
                return openApp(command, service);
            default:
                return PhoneResults.error(command.id, "Unknown phone tool.");
        }
    }

    private void notifyAction(PhoneCommand command) {
        if (listener != null) listener.onAction(command.summary());
    }

    private String screenLockError() {
        PowerManager power = app.getSystemService(PowerManager.class);
        if (power != null && !power.isInteractive()) {
            return "The phone screen is off. Ask the user to turn on and unlock the phone.";
        }
        KeyguardManager keyguard = app.getSystemService(KeyguardManager.class);
        if (keyguard != null && keyguard.isKeyguardLocked()) {
            return "The phone is locked. Ask the user to unlock the phone.";
        }
        return null;
    }

    // --- Ekran görüntüsü -----------------------------------------------------------------------

    private JSONObject screenshot(PhoneCommand command, PhoneControlAccessibilityService service) {
        if (Build.VERSION.SDK_INT < 30) {
            return PhoneResults.error(command.id,
                    "Screenshots need Android 11 or newer on the phone. Use ui_tree to read the screen.");
        }
        for (int attempt = 0; attempt < SCREENSHOT_ATTEMPTS; attempt++) {
            ShotOutcome outcome = takeScreenshotOnce(service);
            if (outcome.bitmap != null) {
                secureWindows.onScreenshotOk();
                try {
                    return encodeScreenshot(command, service, outcome.bitmap);
                } finally {
                    outcome.bitmap.recycle();
                }
            }
            if (outcome.errorCode == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) {
                // Android en sık ~1 sn'de bir ekran görüntüsüne izin verir: kısa bekleyip yeniden dene.
                SystemClock.sleep(SCREENSHOT_RETRY_MS * (attempt + 1));
                continue;
            }
            if (outcome.errorCode == SCREENSHOT_SECURE_WINDOW) {
                secureWindows.onSecureWindow(foregroundPackage(service));
                return PhoneResults.error(command.id,
                        "The screen shows a secure window (e.g. a banking or password screen); Android blocks screenshots of it. "
                                + SecureWindowGuard.BLOCKED);
            }
            if (outcome.errorCode == AccessibilityService.ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS) {
                return PhoneResults.error(command.id, ACCESSIBILITY_OFF);
            }
            return PhoneResults.error(command.id, "Screenshot failed (" + outcome.describe() + ").");
        }
        return PhoneResults.error(command.id, "Screenshot rate limit; wait a second and try again.");
    }

    private static final class ShotOutcome {
        Bitmap bitmap;
        int errorCode = -1;
        boolean timedOut;

        String describe() {
            return timedOut ? "timeout" : "code " + errorCode;
        }
    }

    private ShotOutcome takeScreenshotOnce(PhoneControlAccessibilityService service) {
        ShotOutcome outcome = new ShotOutcome();
        if (Build.VERSION.SDK_INT < 30) return outcome;
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<AccessibilityService.ScreenshotResult> holder = new AtomicReference<>();
        AtomicInteger error = new AtomicInteger(-1);
        try {
            service.takeScreenshot(Display.DEFAULT_DISPLAY, Runnable::run,
                    new AccessibilityService.TakeScreenshotCallback() {
                        @Override
                        public void onSuccess(AccessibilityService.ScreenshotResult result) {
                            holder.set(result);
                            done.countDown();
                        }

                        @Override
                        public void onFailure(int errorCode) {
                            error.set(errorCode);
                            done.countDown();
                        }
                    });
            if (!done.await(5, TimeUnit.SECONDS)) {
                outcome.timedOut = true;
                return outcome;
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            outcome.timedOut = true;
            return outcome;
        } catch (RuntimeException failure) {
            outcome.errorCode = AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR;
            return outcome;
        }
        AccessibilityService.ScreenshotResult result = holder.get();
        if (result == null) {
            outcome.errorCode = error.get();
            return outcome;
        }
        HardwareBuffer buffer = result.getHardwareBuffer();
        try {
            Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, result.getColorSpace());
            if (hardware == null) {
                outcome.errorCode = AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR;
                return outcome;
            }
            // Donanım bitmap'i ölçeklenemez/sıkıştırılamaz: yazılım kopyasına çevir.
            outcome.bitmap = hardware.copy(Bitmap.Config.ARGB_8888, false);
            hardware.recycle();
        } finally {
            buffer.close();
        }
        if (outcome.bitmap == null) outcome.errorCode = AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR;
        return outcome;
    }

    private JSONObject encodeScreenshot(
            PhoneCommand command, PhoneControlAccessibilityService service, Bitmap full) {
        // Görüntünün kendi boyutundan ölçek: fiziksel ekranla aynıdır (yönelim dahil).
        ScreenScale shot = new ScreenScale(full.getWidth(), full.getHeight());
        Bitmap scaled = shot.scale < 1
                ? Bitmap.createScaledBitmap(full, shot.width, shot.height, true)
                : full;
        try {
            String base64 = null;
            for (int quality : new int[] {JPEG_QUALITY, 50, 35}) {
                ByteArrayOutputStream out = new ByteArrayOutputStream(256 * 1024);
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, out);
                base64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
                if (base64.length() <= PhoneResults.MAX_IMAGE_BASE64_CHARS) break;
            }
            String text = String.format(Locale.ROOT,
                    "Screenshot %dx%d (screen coordinates, scale %.4f). Foreground app: %s.",
                    scaled.getWidth(), scaled.getHeight(), shot.scale, foregroundPackage(service));
            return PhoneResults.okWithImage(command.id, text, base64, "image/jpeg", scaled.getWidth(), scaled.getHeight());
        } finally {
            if (scaled != full) scaled.recycle();
        }
    }

    private static String foregroundPackage(PhoneControlAccessibilityService service) {
        try {
            AccessibilityNodeInfo root = service.getRootInActiveWindow();
            CharSequence pkg = root != null ? root.getPackageName() : null;
            return pkg != null ? pkg.toString() : "unknown";
        } catch (RuntimeException error) {
            return "unknown";
        }
    }

    // --- Ekran öğeleri -------------------------------------------------------------------------

    private JSONObject uiTree(PhoneCommand command, PhoneControlAccessibilityService service, ScreenScale scale) {
        List<UiTreeFormatter.UiNode> nodes = new ArrayList<>();
        int[] budget = {MAX_UI_NODES};
        List<AccessibilityWindowInfo> windows;
        try {
            windows = service.getWindows();
        } catch (RuntimeException error) {
            windows = new ArrayList<>();
        }
        boolean any = false;
        for (AccessibilityWindowInfo window : windows) {
            AccessibilityNodeInfo root = window.getRoot();
            if (root == null) continue;
            any = true;
            UiTreeFormatter.UiNode header = new UiTreeFormatter.UiNode();
            header.header = windowHeader(window, root);
            nodes.add(header);
            walk(root, 0, 0, scale, nodes, budget);
        }
        if (!any) {
            AccessibilityNodeInfo root = service.getRootInActiveWindow();
            if (root != null) walk(root, 0, 0, scale, nodes, budget);
        }
        String preamble = String.format(Locale.ROOT,
                "Foreground app: %s. Screen %dx%d (screen coordinates). Each line: [index] class \"text\" desc= id= {flags} [left,top][right,bottom] c=(center). Tap c= to activate an element.",
                foregroundPackage(service), scale.width, scale.height);
        return PhoneResults.ok(command.id, UiTreeFormatter.format(preamble, nodes, PhoneResults.MAX_TEXT_BYTES));
    }

    private static String windowHeader(AccessibilityWindowInfo window, AccessibilityNodeInfo root) {
        String type;
        switch (window.getType()) {
            case AccessibilityWindowInfo.TYPE_APPLICATION:
                type = "app";
                break;
            case AccessibilityWindowInfo.TYPE_INPUT_METHOD:
                type = "keyboard";
                break;
            case AccessibilityWindowInfo.TYPE_SYSTEM:
                type = "system";
                break;
            case AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY:
                type = "overlay";
                break;
            default:
                type = "window";
                break;
        }
        StringBuilder out = new StringBuilder("Window (").append(type);
        CharSequence pkg = root.getPackageName();
        if (pkg != null) out.append(", ").append(pkg);
        if (window.isActive()) out.append(", active");
        out.append(')');
        CharSequence title = window.getTitle();
        if (title != null && title.length() > 0) out.append(' ').append(UiTreeFormatter.quote(title.toString()));
        return out.toString();
    }

    private static void walk(AccessibilityNodeInfo node, int depth, int shownDepth, ScreenScale scale,
            List<UiTreeFormatter.UiNode> out, int[] budget) {
        if (node == null || budget[0] <= 0 || depth > MAX_UI_DEPTH) return;
        if (!node.isVisibleToUser()) return;
        budget[0]--;
        UiTreeFormatter.UiNode item = toUiNode(node, scale, shownDepth);
        boolean shown = UiTreeFormatter.isInteresting(item);
        if (shown) out.add(item);
        int count = node.getChildCount();
        for (int i = 0; i < count && budget[0] > 0; i++) {
            AccessibilityNodeInfo child;
            try {
                child = node.getChild(i);
            } catch (RuntimeException error) {
                continue;
            }
            walk(child, depth + 1, shown ? shownDepth + 1 : shownDepth, scale, out, budget);
        }
    }

    private static UiTreeFormatter.UiNode toUiNode(AccessibilityNodeInfo node, ScreenScale scale, int depth) {
        UiTreeFormatter.UiNode item = new UiTreeFormatter.UiNode();
        item.className = node.getClassName() != null ? node.getClassName().toString() : null;
        item.password = node.isPassword();
        boolean hint = Build.VERSION.SDK_INT >= 26 && node.isShowingHintText();
        CharSequence text = node.getText();
        item.text = text != null && !item.password ? (hint ? "hint: " + text : text.toString()) : null;
        CharSequence desc = node.getContentDescription();
        item.description = desc != null ? desc.toString() : null;
        item.viewId = node.getViewIdResourceName();
        item.clickable = node.isClickable();
        item.longClickable = node.isLongClickable();
        item.editable = node.isEditable();
        item.scrollable = node.isScrollable();
        item.checkable = node.isCheckable();
        item.checked = node.isChecked();
        item.selected = node.isSelected();
        item.focused = node.isFocused();
        item.enabled = node.isEnabled();
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        item.left = scale.toScreen(bounds.left);
        item.top = scale.toScreen(bounds.top);
        item.right = scale.toScreen(bounds.right);
        item.bottom = scale.toScreen(bounds.bottom);
        item.depth = depth;
        return item;
    }

    // --- Jestler -------------------------------------------------------------------------------

    private JSONObject tap(PhoneCommand command, PhoneControlAccessibilityService service, ScreenScale scale) {
        String outside = checkPoints(scale, command.x, command.y);
        if (outside != null) return PhoneResults.error(command.id, outside);
        Path path = new Path();
        path.moveTo(scale.toRealX(command.x), scale.toRealY(command.y));
        String failure = dispatch(service, path, TAP_MS);
        if (failure != null) return PhoneResults.error(command.id, failure);
        return PhoneResults.ok(command.id, "Tapped (" + command.x + ", " + command.y + ").");
    }

    private JSONObject longPress(PhoneCommand command, PhoneControlAccessibilityService service, ScreenScale scale) {
        String outside = checkPoints(scale, command.x, command.y);
        if (outside != null) return PhoneResults.error(command.id, outside);
        Path path = new Path();
        path.moveTo(scale.toRealX(command.x), scale.toRealY(command.y));
        String failure = dispatch(service, path, command.durationMs);
        if (failure != null) return PhoneResults.error(command.id, failure);
        return PhoneResults.ok(command.id,
                "Long-pressed (" + command.x + ", " + command.y + ") for " + command.durationMs + " ms.");
    }

    private JSONObject swipe(PhoneCommand command, PhoneControlAccessibilityService service, ScreenScale scale) {
        String outside = checkPoints(scale, command.x, command.y, command.toX, command.toY);
        if (outside != null) return PhoneResults.error(command.id, outside);
        Path path = new Path();
        path.moveTo(scale.toRealX(command.x), scale.toRealY(command.y));
        path.lineTo(scale.toRealX(command.toX), scale.toRealY(command.toY));
        String failure = dispatch(service, path, command.durationMs);
        if (failure != null) return PhoneResults.error(command.id, failure);
        return PhoneResults.ok(command.id, "Swiped (" + command.x + ", " + command.y + ") → ("
                + command.toX + ", " + command.toY + ") in " + command.durationMs + " ms.");
    }

    private static String checkPoints(ScreenScale scale, int... xy) {
        for (int i = 0; i + 1 < xy.length; i += 2) {
            if (!scale.contains(xy[i], xy[i + 1])) {
                return "Point (" + xy[i] + ", " + xy[i + 1] + ") is outside the screen (" + scale.width + "x"
                        + scale.height + " screen coordinates). Take a new screenshot; the screen may have rotated.";
            }
        }
        return null;
    }

    /** Jesti ana iş parçacığından gönderir ve bitmesini bekler; hata metni ya da {@code null}. */
    private String dispatch(PhoneControlAccessibilityService service, Path path, long durationMs) {
        GestureDescription gesture = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(path, 0, Math.max(1, durationMs)))
                .build();
        CountDownLatch done = new CountDownLatch(1);
        // 0 = bekliyor, 1 = tamamlandı, 2 = iptal, 3 = gönderilemedi.
        AtomicInteger outcome = new AtomicInteger(0);
        main.post(() -> {
            boolean dispatched;
            try {
                dispatched = service.dispatchGesture(gesture, new AccessibilityService.GestureResultCallback() {
                    @Override
                    public void onCompleted(GestureDescription description) {
                        outcome.compareAndSet(0, 1);
                        done.countDown();
                    }

                    @Override
                    public void onCancelled(GestureDescription description) {
                        outcome.compareAndSet(0, 2);
                        done.countDown();
                    }
                }, main);
            } catch (RuntimeException error) {
                dispatched = false;
            }
            if (!dispatched) {
                outcome.compareAndSet(0, 3);
                done.countDown();
            }
        });
        try {
            if (!done.await(durationMs + 4_000, TimeUnit.MILLISECONDS)) {
                return "The gesture did not finish in time.";
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return "The gesture was interrupted.";
        }
        switch (outcome.get()) {
            case 1:
                return null;
            case 2:
                return "The gesture was cancelled by the system (another touch or gesture interrupted it).";
            default:
                return "The phone refused the gesture. Check that Sovra's accessibility service is on.";
        }
    }

    // --- Yazma ve tuşlar -----------------------------------------------------------------------

    private JSONObject typeText(PhoneCommand command, PhoneControlAccessibilityService service) {
        AccessibilityNodeInfo focused = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focused == null) {
            return PhoneResults.error(command.id, "No text field is focused. Tap a text field first, then call type_text.");
        }
        if (focused.isPassword()) {
            return PhoneResults.error(command.id,
                    "The focused field is a password field; typing into password fields is not allowed. Ask the user to type it.");
        }
        if (!focused.isEditable()) {
            return PhoneResults.error(command.id, "The focused element is not an editable text field.");
        }
        String current = "";
        CharSequence existing = focused.getText();
        boolean hint = Build.VERSION.SDK_INT >= 26 && focused.isShowingHintText();
        if (existing != null && !hint) current = existing.toString();
        String next = command.replace ? command.text : current + command.text;
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next);
        if (!focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
            return PhoneResults.error(command.id, "The text field did not accept the text.");
        }
        // İmleci sona taşı (sonraki ekleme doğru yere gitsin).
        Bundle selection = new Bundle();
        selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, next.length());
        selection.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, next.length());
        focused.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selection);
        String mode = command.replace ? "replaced the field text" : "appended";
        return PhoneResults.ok(command.id, "Typed " + command.text.length() + " characters (" + mode + ").");
    }

    private JSONObject press(PhoneCommand command, PhoneControlAccessibilityService service) {
        int action;
        switch (command.key) {
            case "back":
                action = AccessibilityService.GLOBAL_ACTION_BACK;
                break;
            case "home":
                action = AccessibilityService.GLOBAL_ACTION_HOME;
                break;
            case "recents":
                action = AccessibilityService.GLOBAL_ACTION_RECENTS;
                break;
            case "notifications":
                action = AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS;
                break;
            case "quick_settings":
                action = AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS;
                break;
            case "lock_screen":
                if (Build.VERSION.SDK_INT < 28) {
                    return PhoneResults.error(command.id, "lock_screen needs Android 9 or newer.");
                }
                action = AccessibilityService.GLOBAL_ACTION_LOCK_SCREEN;
                break;
            case "enter":
                return pressEnter(command, service);
            default:
                return PhoneResults.error(command.id, "Unknown key.");
        }
        if (!service.performGlobalAction(action)) {
            return PhoneResults.error(command.id, "The phone did not perform '" + command.key + "'.");
        }
        return PhoneResults.ok(command.id, "Pressed " + command.key + ".");
    }

    private JSONObject pressEnter(PhoneCommand command, PhoneControlAccessibilityService service) {
        if (Build.VERSION.SDK_INT < 30) {
            return PhoneResults.error(command.id, "enter needs Android 11 or newer; tap the keyboard's action key instead.");
        }
        AccessibilityNodeInfo focused = service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focused == null) {
            return PhoneResults.error(command.id, "No text field is focused; enter has nothing to act on.");
        }
        int enter = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId();
        if (!focused.performAction(enter)) {
            return PhoneResults.error(command.id, "The focused field did not accept enter.");
        }
        return PhoneResults.ok(command.id, "Pressed enter.");
    }

    // --- Uygulamalar ---------------------------------------------------------------------------

    private List<AppMatcher.App> launcherApps() {
        PackageManager pm = app.getPackageManager();
        Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> infos = pm.queryIntentActivities(launcher, 0);
        List<AppMatcher.App> apps = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (ResolveInfo info : infos) {
            if (info.activityInfo == null) continue;
            String pkg = info.activityInfo.packageName;
            if (pkg == null || !seen.add(pkg)) continue;
            CharSequence label = info.loadLabel(pm);
            apps.add(new AppMatcher.App(label != null ? label.toString() : pkg, pkg));
        }
        return apps;
    }

    private JSONObject listApps(PhoneCommand command) {
        List<AppMatcher.App> all = launcherApps();
        List<AppMatcher.App> shown = AppMatcher.filter(command.query, all, MAX_APPS);
        StringBuilder text = new StringBuilder();
        if (command.query != null) {
            text.append(shown.size()).append(" launcher apps matching \"").append(command.query).append("\"");
        } else {
            text.append(all.size()).append(" launcher apps");
            if (all.size() > shown.size()) text.append(" (first ").append(shown.size()).append(')');
        }
        text.append(":\n");
        for (AppMatcher.App item : shown) {
            text.append(item.label).append(" — ").append(item.packageName).append('\n');
        }
        if (shown.isEmpty()) text.append("(none)\n");
        return PhoneResults.ok(command.id, text.toString());
    }

    private JSONObject openApp(PhoneCommand command, PhoneControlAccessibilityService service) {
        PackageManager pm = app.getPackageManager();
        String pkg = command.packageName;
        String label = null;
        if (pkg == null) {
            AppMatcher.Result result = AppMatcher.find(command.name, launcherApps());
            if (result.match == null) {
                StringBuilder message = new StringBuilder("No app matches \"").append(command.name).append("\".");
                if (!result.candidates.isEmpty()) {
                    message.append(" Closest:");
                    for (AppMatcher.App candidate : result.candidates) message.append(' ').append(candidate).append(';');
                } else {
                    message.append(" Use list_apps to see installed apps.");
                }
                return PhoneResults.error(command.id, message.toString());
            }
            pkg = result.match.packageName;
            label = result.match.label;
        }
        Intent intent = pm.getLaunchIntentForPackage(pkg);
        if (intent == null) {
            return PhoneResults.error(command.id, "No launchable app with package " + pkg + ". Use list_apps.");
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
        try {
            // Bağlı erişilebilirlik servisinden başlatma: arka plandan etkinlik başlatma kısıtından muaf.
            service.startActivity(intent);
        } catch (RuntimeException error) {
            return PhoneResults.error(command.id, "Could not open " + pkg + ": " + error.getClass().getSimpleName());
        }
        return PhoneResults.ok(command.id, "Opened " + (label != null ? label + " (" + pkg + ")" : pkg) + ".");
    }
}
