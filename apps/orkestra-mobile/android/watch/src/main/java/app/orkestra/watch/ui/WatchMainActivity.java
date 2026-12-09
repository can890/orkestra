package app.orkestra.watch.ui;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.text.style.StyleSpan;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.view.ViewConfigurationCompat;
import app.orkestra.watch.model.WatchTaskItem;
import app.orkestra.watch.net.WatchHostRpc;
import app.orkestra.watch.net.WatchWearBridge;
import app.orkestra.watch.service.WatchSessionHub;
import app.orkestra.watch.service.WatchWakeService;
import app.orkestra.watch.store.WatchPrefs;
import java.util.ArrayList;
import java.util.List;

/**
 * Galaxy Watch 8 Classic ana ekranı:
 * - Sayfa 0 (Ana Asistan Küresi): Sadece konuşarak soru sorma, görev verme, yeni proje başlatma ve
 *   biten görev özetlerini dinleme. Merkez küreye dokunarak anında konuşma başlatma/bitirme.
 * - Sayfa 1 (Canlı & Biten Görevler): Döner çerçeveyle (bezel) görevler arasında gezinme; herhangi bir
 *   göreve dokunarak doğrudan o görevi sesle geliştirme ("Şunu da ekle").
 * - Sayfa 2 (Kontrol & Eşleşme): "Hey Sovra" uyandırma anahtarı, sesli yanıt anahtarı, yeni konuşma
 *   ve telefondan tek dokunuşla Bluetooth eşitleme.
 */
public final class WatchMainActivity extends Activity implements WatchSessionHub.Listener {
    public static final String EXTRA_IMMEDIATE_LISTEN = "immediateListen";
    private static final int REQ_PERMISSIONS = 6101;
    private static final int TOTAL_PAGES = 3;

    private WatchPrefs prefs;
    private FrameLayout rootLayout;
    private WatchOrbView orbView;

    // Sayfa 0: Ana Sesli Asistan Katmanı
    private LinearLayout assistantOverlay;
    private TextView statusPillView;
    private TextView badgePillView;
    private ScrollView captionScrollView;
    private TextView transcriptView;
    private TextView replyView;
    /** Konuşurken kelime kelime akan canlı yazı (son kelime vurgulu, yanıp sönen imleç). */
    private TextView liveTextView;
    private String liveText = "";
    private boolean liveCaretOn = true;
    private final Handler liveCaretHandler = new Handler(Looper.getMainLooper());
    private final Runnable liveCaretBlink = new Runnable() {
        @Override
        public void run() {
            liveCaretOn = !liveCaretOn;
            if (liveTextView != null && liveTextView.getVisibility() == View.VISIBLE) {
                renderLiveText(liveText, false);
                liveCaretHandler.postDelayed(this, 480L);
            }
        }
    };
    private TextView bezelHintView;

    // Sayfa 1: Görevler Katmanı
    private ScrollView tasksScrollView;
    private LinearLayout tasksContainer;

    // Sayfa 2: Kontrol & Bağlantı Katmanı
    private ScrollView controlsScrollView;
    private TextView wakeToggleBtn;
    private TextView speakToggleBtn;
    private TextView volumeBtn;
    private TextView syncPhoneBtn;
    private TextView connStatusText;

    private int activePage = 0;
    private float rotaryAccumulator = 0f;
    private float touchDownX = 0f;
    private float touchDownY = 0f;
    private boolean pendingAutoListenAfterPerm = false;
    private String pendingTargetConvId = "";
    private String pendingTargetTaskTitle = "";
    private WatchSessionHub.Snapshot latestSnapshot;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        // Ekranı yalnız canlı konuşma sırasında açık tut (bkz. updateScreenAndAutoClose); eskiden
        // her zaman açık tutuluyordu ve konuşma bitse de saatin ekranı hiç kapanmıyordu.

        prefs = new WatchPrefs(this);
        buildCircularUi();
        ensurePermissionsAndService();
        handleLaunchIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleLaunchIntent(intent);
    }

    /** "Hey Sovra" ile kendiliğinden açıldıysa konuşma bitince saat kadranına döner. */
    public static final String EXTRA_OPENED_BY_WAKE = "app.orkestra.watch.OPENED_BY_WAKE";
    private static final long AUTO_CLOSE_DELAY_MS = 2_500L;
    /** Saat "Hey Sovra"yı başka cihaza (Mac/telefon) bıraktığında ayarlanır: pencere beklemeden kapanır. */
    public static volatile long wakeYieldedAtMs = 0L;
    private static final long YIELD_CLOSE_WINDOW_MS = 4_000L;
    private boolean openedByWake = false;
    private boolean sawLivePhase = false;
    private final Runnable autoCloseRunnable = () -> {
        if (!openedByWake || isFinishing()) return;
        WatchSessionHub.Snapshot s = latestSnapshot;
        if (s != null && isLivePhase(s.phase)) return;
        openedByWake = false;
        sawLivePhase = false;
        finish();
    };

    private static boolean isLivePhase(WatchSessionHub.Phase phase) {
        return phase == WatchSessionHub.Phase.LISTENING
                || phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN
                || phase == WatchSessionHub.Phase.THINKING
                || phase == WatchSessionHub.Phase.SPEAKING;
    }

    @Override
    public void onUserInteraction() {
        super.onUserInteraction();
        // Kullanıcı ekranla ilgileniyor: kendiliğinden kapanma iptal (ekran normal zaman aşımıyla söner).
        openedByWake = false;
        liveCaretHandler.removeCallbacks(autoCloseRunnable);
    }

    private void updateScreenAndAutoClose(WatchSessionHub.Phase phase) {
        boolean live = isLivePhase(phase);
        if (live) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            sawLivePhase = true;
            liveCaretHandler.removeCallbacks(autoCloseRunnable);
            return;
        }
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // Pencere geç açılıp konuşmayı hiç canlı görmemiş olabilir (saat sırayı başka cihaza
        // bıraktı): yine de kapan. Canlı faz gelirse kapanma iptal edilir.
        if (openedByWake) {
            boolean yielded = System.currentTimeMillis() - wakeYieldedAtMs < YIELD_CLOSE_WINDOW_MS;
            liveCaretHandler.removeCallbacks(autoCloseRunnable);
            liveCaretHandler.postDelayed(autoCloseRunnable, yielded ? 150L : AUTO_CLOSE_DELAY_MS);
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        WatchSessionHub.addListener(this);
        if (hasMicPermission() && prefs.isWakeEnabled() && !WatchWakeService.isHealthy()) {
            WatchWakeService.startIfPermitted(this);
        }
        if (prefs.loadHosts().isEmpty()) {
            WatchWearBridge.requestHostsFromPhoneAsync(this, () -> WatchWakeService.reloadHosts(this));
        }
        rootLayout.requestFocus();
    }

    @Override
    protected void onStop() {
        liveCaretHandler.removeCallbacks(liveCaretBlink);
        WatchSessionHub.removeListener(this);
        super.onStop();
    }

    private void handleLaunchIntent(Intent intent) {
        if (intent == null) return;
        if (intent.getBooleanExtra(EXTRA_OPENED_BY_WAKE, false)) {
            openedByWake = true;
            sawLivePhase = false;
        }
        String action = intent.getAction();
        Uri data = intent.getData();
        if (data != null && "sovra-watch".equals(data.getScheme())) {
            String pairPayload = data.getQueryParameter("payload");
            if (pairPayload != null && prefs.upsertHostFromPayloadJson(pairPayload)) {
                WatchWakeService.reloadHosts(this);
            }
        }

        String targetConv = intent.getStringExtra(WatchWakeService.EXTRA_TARGET_CONV_ID);
        if (intent.getBooleanExtra("voiceSelfTest", false)) {
            WatchWakeService.requestVoiceSelfTest(this);
            return;
        }
        String targetTitle = intent.getStringExtra(WatchWakeService.EXTRA_TARGET_TASK_TITLE);
        if (targetConv != null && !targetConv.isEmpty()) {
            pendingTargetConvId = targetConv;
            pendingTargetTaskTitle = targetTitle == null ? "" : targetTitle;
        }

        boolean isAssistShortcut = Intent.ACTION_ASSIST.equals(action)
                || "android.intent.action.VOICE_COMMAND".equals(action)
                || intent.getBooleanExtra(EXTRA_IMMEDIATE_LISTEN, false);

        if (isAssistShortcut) {
            switchToPage(0, false);
            triggerVoiceNow(pendingTargetConvId, pendingTargetTaskTitle);
        }
    }

    private void ensurePermissionsAndService() {
        List<String> missing = new ArrayList<>();
        if (!hasMicPermission()) {
            missing.add(Manifest.permission.RECORD_AUDIO);
        }
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!missing.isEmpty()) {
            ActivityCompat.requestPermissions(
                    this, missing.toArray(new String[0]), REQ_PERMISSIONS);
            return;
        }
        if (prefs.isWakeEnabled()) {
            WatchWakeService.startIfPermitted(this);
        }
    }

    private boolean hasMicPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_PERMISSIONS) return;
        if (hasMicPermission()) {
            if (prefs.isWakeEnabled()) {
                WatchWakeService.startIfPermitted(this);
            }
            if (pendingAutoListenAfterPerm) {
                pendingAutoListenAfterPerm = false;
                WatchWakeService.triggerManualListen(this, pendingTargetConvId, pendingTargetTaskTitle);
            }
        }
    }

    private void triggerVoiceNow(String targetConvId, String targetTitle) {
        if (!hasMicPermission()) {
            pendingAutoListenAfterPerm = true;
            pendingTargetConvId = targetConvId == null ? "" : targetConvId;
            pendingTargetTaskTitle = targetTitle == null ? "" : targetTitle;
            ActivityCompat.requestPermissions(
                    this, new String[]{Manifest.permission.RECORD_AUDIO}, REQ_PERMISSIONS);
            return;
        }
        rootLayout.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
        WatchWakeService.triggerManualListen(this, targetConvId, targetTitle);
    }

    private void onCenterOrbTapped() {
        WatchSessionHub.Phase phase = latestSnapshot != null
                ? latestSnapshot.phase
                : WatchSessionHub.Phase.STANDBY;
        if (phase == WatchSessionHub.Phase.LISTENING
                || phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN) {
            rootLayout.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
            WatchWakeService.finishCurrentListen(this);
            return;
        }
        if (phase == WatchSessionHub.Phase.SPEAKING) {
            triggerVoiceNow(pendingTargetConvId, pendingTargetTaskTitle);
            return;
        }
        if (phase == WatchSessionHub.Phase.TASK_DONE && !pendingTargetConvId.isEmpty()) {
            triggerVoiceNow(pendingTargetConvId, pendingTargetTaskTitle);
            return;
        }
        if (phase == WatchSessionHub.Phase.UNPAIRED && prefs.loadHosts().isEmpty()) {
            WatchWearBridge.requestHostsFromPhoneAsync(this, () -> WatchWakeService.reloadHosts(this));
        }
        triggerVoiceNow("", "");
    }

    private void buildCircularUi() {
        rootLayout = new FrameLayout(this) {
            @Override
            public boolean onInterceptTouchEvent(MotionEvent ev) {
                handleHorizontalSwipeGesture(ev, false);
                return super.onInterceptTouchEvent(ev);
            }
        };
        rootLayout.setBackgroundColor(Color.BLACK);
        rootLayout.setFocusable(true);
        rootLayout.setFocusableInTouchMode(true);

        orbView = new WatchOrbView(this);
        rootLayout.addView(orbView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));

        // Dokunma ve yatay kaydırma ile sayfa geçişi + küre dokunuşu
        orbView.setOnTouchListener((v, event) -> {
            if (handleHorizontalSwipeGesture(event, true)) {
                return true;
            }
            if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                float dx = Math.abs(event.getX() - touchDownX);
                float dy = Math.abs(event.getY() - touchDownY);
                if (dx < dp(14) && dy < dp(14)) {
                    if (event.getY() < dp(28)) {
                        switchToPage((activePage + 1) % TOTAL_PAGES, true);
                    } else if (activePage == 0) {
                        onCenterOrbTapped();
                    }
                }
            }
            return true;
        });

        // Galaxy Watch 8 Classic fiziksel döner çerçeve (Rotary Bezel) desteği
        rootLayout.setOnGenericMotionListener((v, event) -> {
            if (event.getAction() == MotionEvent.ACTION_SCROLL
                    && event.isFromSource(InputDevice.SOURCE_ROTARY_ENCODER)) {
                float delta = -event.getAxisValue(MotionEvent.AXIS_SCROLL)
                        * ViewConfigurationCompat.getScaledVerticalScrollFactor(
                                ViewConfiguration.get(WatchMainActivity.this), WatchMainActivity.this);
                handleRotaryBezelDelta(delta);
                return true;
            }
            return false;
        });

        buildAssistantOverlay();
        buildTasksOverlay();
        buildControlsOverlay();

        setContentView(rootLayout);
        switchToPage(0, false);
    }

    private boolean handleHorizontalSwipeGesture(MotionEvent ev, boolean allowConsume) {
        int action = ev.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            touchDownX = ev.getX();
            touchDownY = ev.getY();
        } else if (action == MotionEvent.ACTION_UP && allowConsume) {
            float dx = ev.getX() - touchDownX;
            float dy = ev.getY() - touchDownY;
            if (Math.abs(dx) > dp(42) && Math.abs(dx) > Math.abs(dy) * 1.35f) {
                if (dx < 0 && activePage < TOTAL_PAGES - 1) {
                    switchToPage(activePage + 1, true);
                    return true;
                } else if (dx > 0 && activePage > 0) {
                    switchToPage(activePage - 1, true);
                    return true;
                }
            }
        }
        return false;
    }

    private void handleRotaryBezelDelta(float deltaPx) {
        ScrollView activeScroll = activePage == 0
                ? captionScrollView
                : (activePage == 1 ? tasksScrollView : controlsScrollView);

        if (activeScroll != null && activeScroll.getVisibility() == View.VISIBLE) {
            int dir = deltaPx > 0 ? 1 : -1;
            if (activeScroll.canScrollVertically(dir)) {
                activeScroll.smoothScrollBy(0, Math.round(deltaPx));
                rotaryAccumulator = 0f;
                return;
            }
        }

        rotaryAccumulator += deltaPx;
        float stepThreshold = dp(46);
        if (rotaryAccumulator >= stepThreshold) {
            rotaryAccumulator = 0f;
            if (activePage < TOTAL_PAGES - 1) {
                switchToPage(activePage + 1, true);
            }
        } else if (rotaryAccumulator <= -stepThreshold) {
            rotaryAccumulator = 0f;
            if (activePage > 0) {
                switchToPage(activePage - 1, true);
            }
        }
    }

    private void switchToPage(int nextPage, boolean haptic) {
        int clamped = Math.max(0, Math.min(TOTAL_PAGES - 1, nextPage));
        activePage = clamped;
        rotaryAccumulator = 0f;

        assistantOverlay.setVisibility(clamped == 0 ? View.VISIBLE : View.GONE);
        tasksScrollView.setVisibility(clamped == 1 ? View.VISIBLE : View.GONE);
        controlsScrollView.setVisibility(clamped == 2 ? View.VISIBLE : View.GONE);
        orbView.setActivePage(clamped, TOTAL_PAGES, clamped == 0);

        if (clamped == 1) {
            WatchWakeService.requestRefreshTasks(this);
            rebuildTasksList(latestSnapshot != null ? latestSnapshot.tasks : prefs.loadTrackedTasks());
        } else if (clamped == 2) {
            refreshControlButtons();
        }

        if (haptic) {
            rootLayout.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
        }
        rootLayout.requestFocus();
    }

    private void buildAssistantOverlay() {
        assistantOverlay = new LinearLayout(this);
        assistantOverlay.setOrientation(LinearLayout.VERTICAL);
        assistantOverlay.setGravity(Gravity.CENTER_HORIZONTAL);
        assistantOverlay.setPadding(dp(20), dp(18), dp(20), dp(14));

        // Üst durum kapsülü
        statusPillView = new TextView(this);
        statusPillView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        statusPillView.setTextColor(Color.rgb(226, 232, 240));
        statusPillView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        statusPillView.setGravity(Gravity.CENTER);
        statusPillView.setSingleLine(true);
        statusPillView.setEllipsize(TextUtils.TruncateAt.END);
        statusPillView.setPadding(dp(10), dp(3), dp(10), dp(3));
        statusPillView.setBackground(pillDrawable(Color.argb(175, 15, 23, 42), Color.argb(80, 148, 163, 184), dp(12)));
        statusPillView.setOnClickListener(v -> switchToPage(1, true));
        LinearLayout.LayoutParams topLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        assistantOverlay.addView(statusPillView, topLp);

        // Orta boşluk: arka plandaki yaşayan Sovra küresine dokunmaları geçirir
        View orbSpacer = new View(this);
        orbSpacer.setClickable(false);
        LinearLayout.LayoutParams spacerLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);
        assistantOverlay.addView(orbSpacer, spacerLp);

        // Görev / Yeni Proje eylem rozeti
        badgePillView = new TextView(this);
        badgePillView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
        badgePillView.setTextColor(Color.rgb(167, 243, 208));
        badgePillView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        badgePillView.setGravity(Gravity.CENTER);
        badgePillView.setSingleLine(true);
        badgePillView.setEllipsize(TextUtils.TruncateAt.END);
        badgePillView.setPadding(dp(9), dp(2), dp(9), dp(2));
        badgePillView.setBackground(pillDrawable(Color.argb(165, 6, 78, 59), Color.argb(120, 52, 211, 153), dp(10)));
        badgePillView.setVisibility(View.GONE);
        badgePillView.setOnClickListener(v -> switchToPage(1, true));
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        badgeLp.bottomMargin = dp(3);
        assistantOverlay.addView(badgePillView, badgeLp);

        // Alt yuvarlak güvenli konuşma ve yanıt alanı
        captionScrollView = new ScrollView(this);
        captionScrollView.setVerticalScrollBarEnabled(false);
        captionScrollView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        LinearLayout captionBox = new LinearLayout(this);
        captionBox.setOrientation(LinearLayout.VERTICAL);
        captionBox.setGravity(Gravity.CENTER_HORIZONTAL);
        captionBox.setOnClickListener(v -> onCenterOrbTapped());

        transcriptView = new TextView(this);
        transcriptView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f);
        transcriptView.setTextColor(Color.rgb(148, 163, 184));
        transcriptView.setGravity(Gravity.CENTER);
        transcriptView.setMaxLines(2);
        transcriptView.setEllipsize(TextUtils.TruncateAt.END);
        captionBox.addView(transcriptView);

        liveTextView = new TextView(this);
        liveTextView.setGravity(Gravity.CENTER);
        liveTextView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        liveTextView.setLineSpacing(0f, 1.05f);
        liveTextView.setMaxLines(3);
        liveTextView.setPadding(dp(6), 0, dp(6), 0);
        liveTextView.setShadowLayer(dp(6), 0f, 0f, Color.argb(110, 56, 189, 248));
        liveTextView.setVisibility(View.GONE);
        captionBox.addView(liveTextView);

        replyView = new TextView(this);
        replyView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        replyView.setTextColor(Color.rgb(248, 250, 252));
        replyView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        replyView.setGravity(Gravity.CENTER);
        replyView.setPadding(dp(4), dp(2), dp(4), dp(2));
        captionBox.addView(replyView);

        captionScrollView.addView(captionBox);
        LinearLayout.LayoutParams capLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(54));
        assistantOverlay.addView(captionScrollView, capLp);

        bezelHintView = new TextView(this);
        bezelHintView.setText("Çerçeveyi çevir → Görevler");
        bezelHintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 8.5f);
        bezelHintView.setTextColor(Color.argb(130, 148, 163, 184));
        bezelHintView.setGravity(Gravity.CENTER);
        assistantOverlay.addView(bezelHintView);

        rootLayout.addView(assistantOverlay, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void buildTasksOverlay() {
        tasksScrollView = new ScrollView(this);
        tasksScrollView.setVerticalScrollBarEnabled(false);
        tasksScrollView.setBackgroundColor(Color.argb(215, 3, 5, 9));

        tasksContainer = new LinearLayout(this);
        tasksContainer.setOrientation(LinearLayout.VERTICAL);
        tasksContainer.setGravity(Gravity.CENTER_HORIZONTAL);
        tasksContainer.setPadding(dp(22), dp(26), dp(22), dp(40));

        tasksScrollView.addView(tasksContainer, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        rootLayout.addView(tasksScrollView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void rebuildTasksList(List<WatchTaskItem> items) {
        tasksContainer.removeAllViews();

        TextView header = new TextView(this);
        header.setText("Görevler · Sesle Geliştir");
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        header.setTextColor(Color.rgb(56, 189, 248));
        header.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        header.setGravity(Gravity.CENTER);
        header.setPadding(0, 0, 0, dp(8));
        tasksContainer.addView(header);

        if (items == null || items.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText("Henüz başlatılmış görev yok.\n\nAna kürede \"Hey Sovra\" diyerek görev verebilir veya yeni proje başlatabilirsin.");
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
            empty.setTextColor(Color.rgb(148, 163, 184));
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(dp(6), dp(12), dp(6), dp(12));
            tasksContainer.addView(empty);
        } else {
            for (WatchTaskItem task : items) {
                tasksContainer.addView(createTaskCard(task));
            }
        }

        TextView backBtn = createActionPill("← Küreye Dön", Color.argb(190, 30, 41, 59));
        backBtn.setOnClickListener(v -> switchToPage(0, true));
        tasksContainer.addView(backBtn);
    }

    private View createTaskCard(WatchTaskItem task) {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(11), dp(8), dp(11), dp(8));

        int borderColor = task.isRunning()
                ? Color.argb(150, 56, 189, 248)
                : (task.isError() ? Color.argb(150, 251, 113, 133) : Color.argb(150, 52, 211, 153));
        card.setBackground(pillDrawable(Color.argb(220, 15, 21, 32), borderColor, dp(14)));

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(7);
        card.setLayoutParams(lp);

        TextView meta = new TextView(this);
        meta.setText(task.projectName + " · " + task.statusLabelTr());
        meta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
        meta.setTextColor(task.isRunning()
                ? Color.rgb(56, 189, 248)
                : (task.isError() ? Color.rgb(251, 113, 133) : Color.rgb(52, 211, 153)));
        meta.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        card.addView(meta);

        TextView title = new TextView(this);
        title.setText(task.taskTitle);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        title.setTextColor(Color.WHITE);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        card.addView(title);

        if (!task.summaryPreview.isEmpty()) {
            TextView preview = new TextView(this);
            preview.setText(task.summaryPreview);
            preview.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
            preview.setTextColor(Color.rgb(148, 163, 184));
            preview.setMaxLines(2);
            preview.setEllipsize(TextUtils.TruncateAt.END);
            preview.setPadding(0, dp(2), 0, 0);
            card.addView(preview);
        }

        TextView cta = new TextView(this);
        cta.setText("Dokun ve Sesle Geliştir →");
        cta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9f);
        cta.setTextColor(Color.rgb(125, 211, 252));
        cta.setPadding(0, dp(3), 0, 0);
        card.addView(cta);

        card.setOnClickListener(v -> {
            pendingTargetConvId = task.conversationId;
            pendingTargetTaskTitle = task.taskTitle;
            switchToPage(0, true);
            triggerVoiceNow(task.conversationId, task.taskTitle);
        });
        return card;
    }

    private void buildControlsOverlay() {
        controlsScrollView = new ScrollView(this);
        controlsScrollView.setVerticalScrollBarEnabled(false);
        controlsScrollView.setBackgroundColor(Color.argb(220, 3, 5, 9));

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(24), dp(26), dp(24), dp(42));

        TextView header = new TextView(this);
        header.setText("Saat Kontrolleri");
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        header.setTextColor(Color.rgb(167, 139, 250));
        header.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        header.setGravity(Gravity.CENTER);
        header.setPadding(0, 0, 0, dp(6));
        box.addView(header);

        connStatusText = new TextView(this);
        connStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
        connStatusText.setTextColor(Color.rgb(148, 163, 184));
        connStatusText.setGravity(Gravity.CENTER);
        connStatusText.setPadding(0, 0, 0, dp(8));
        box.addView(connStatusText);

        // Bilgisayar seçimi yok: sesli asistan her zaman önce Mac'i, ulaşılamazsa Huawei'yi kullanır.

        wakeToggleBtn = createActionPill("Hey Sovra: Açık", Color.argb(200, 15, 23, 42));
        wakeToggleBtn.setOnClickListener(v -> {
            boolean next = !prefs.isWakeEnabled();
            prefs.setWakeEnabled(next);
            if (next) {
                ensurePermissionsAndService();
            } else {
                WatchWakeService.stopServiceCleanly(this);
            }
            refreshControlButtons();
            rootLayout.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
        });
        box.addView(wakeToggleBtn);

        speakToggleBtn = createActionPill("Sesli Yanıt: Açık", Color.argb(200, 15, 23, 42));
        speakToggleBtn.setOnClickListener(v -> {
            boolean next = !prefs.isSpeakRepliesEnabled();
            prefs.setSpeakRepliesEnabled(next);
            prefs.setAnnounceTasksEnabled(next);
            refreshControlButtons();
            rootLayout.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
        });
        box.addView(speakToggleBtn);

        volumeBtn = createActionPill("Hoparlör Sesi Artır / Test", Color.argb(200, 30, 41, 59));
        volumeBtn.setOnClickListener(v -> {
            WatchWakeService.requestCycleVolume(this);
            rootLayout.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
        });
        box.addView(volumeBtn);

        TextView newConvBtn = createActionPill("Yeni Konuşma Başlat", Color.argb(200, 23, 37, 84));
        newConvBtn.setOnClickListener(v -> {
            WatchWakeService.requestNewConversation(this);
            switchToPage(0, true);
        });
        box.addView(newConvBtn);

        syncPhoneBtn = createActionPill("Telefondan Eşitle", Color.argb(200, 6, 78, 59));
        syncPhoneBtn.setOnClickListener(v -> {
            syncPhoneBtn.setText("Telefondan alınıyor…");
            rootLayout.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
            WatchWearBridge.requestHostsFromPhoneAsync(this, () -> runOnUiThread(() -> {
                WatchWakeService.reloadHosts(this);
                refreshControlButtons();
            }));
        });
        box.addView(syncPhoneBtn);

        TextView backBtn = createActionPill("← Küreye Dön", Color.argb(180, 30, 41, 59));
        backBtn.setOnClickListener(v -> switchToPage(0, true));
        box.addView(backBtn);

        controlsScrollView.addView(box, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        rootLayout.addView(controlsScrollView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void refreshControlButtons() {
        boolean wakeOn = prefs.isWakeEnabled();
        boolean speakOn = prefs.isSpeakRepliesEnabled();
        wakeToggleBtn.setText(wakeOn ? "Hey Sovra Dinleme: Açık" : "Hey Sovra Dinleme: Kapalı");
        speakToggleBtn.setText(speakOn ? "Sesli Yanıt & Özet: Açık" : "Sesli Yanıt & Özet: Sessiz");
        syncPhoneBtn.setText("Telefondan Eşitle");

        String mode = latestSnapshot != null ? latestSnapshot.connectionMode : "";
        String connDesc;
        if (WatchHostRpc.CONN_WIFI_DIRECT.equals(mode)) {
            connDesc = "Doğrudan Ağ Bağlı · " + prefs.getLastHostName();
        } else if (WatchHostRpc.CONN_PHONE_RELAY.equals(mode)) {
            connDesc = "Telefon Bluetooth Köprüsü Aktif";
        } else if (!prefs.loadHosts().isEmpty()) {
            connDesc = "Eşleşmiş (" + prefs.getLastHostName() + ") · Bekleniyor";
        } else {
            connDesc = "Eşleşme bekleniyor (Sovra Mobile açık olmalı)";
        }
        connStatusText.setText(connDesc);
    }

    private TextView createActionPill(String label, int bgColor) {
        TextView btn = new TextView(this);
        btn.setText(label);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        btn.setTextColor(Color.WHITE);
        btn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(12), dp(9), dp(12), dp(9));
        btn.setBackground(pillDrawable(bgColor, Color.argb(85, 148, 163, 184), dp(16)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(6);
        btn.setLayoutParams(lp);
        return btn;
    }

    @Override
    public void onSnapshotChanged(WatchSessionHub.Snapshot snapshot) {
        this.latestSnapshot = snapshot;
        updateScreenAndAutoClose(snapshot.phase);
        orbView.setPhase(snapshot.phase);
        orbView.setAudioLevel(snapshot.audioLevel);

        statusPillView.setText(snapshot.statusLine.isEmpty() ? "Hey Sovra Hazır" : snapshot.statusLine);

        if (!snapshot.actionBadge.isEmpty()) {
            badgePillView.setText(snapshot.actionBadge);
            badgePillView.setVisibility(View.VISIBLE);
        } else {
            badgePillView.setVisibility(View.GONE);
        }

        boolean listeningPhase = snapshot.phase == WatchSessionHub.Phase.LISTENING
                || snapshot.phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN;
        boolean liveDictation = listeningPhase && !snapshot.transcript.isEmpty();
        if (!snapshot.transcript.isEmpty() && !liveDictation) {
            transcriptView.setText("“" + snapshot.transcript + "”");
            transcriptView.setVisibility(View.VISIBLE);
        } else {
            transcriptView.setVisibility(View.GONE);
        }

        if (liveDictation) {
            // Canlı yazı: söylenenler kelime kelime büyük puntoyla akar; son kelime vurgulanır.
            replyView.setVisibility(View.GONE);
            boolean wasHidden = liveTextView.getVisibility() != View.VISIBLE;
            liveTextView.setVisibility(View.VISIBLE);
            boolean grew = !snapshot.transcript.equals(liveText);
            liveText = snapshot.transcript;
            renderLiveText(liveText, grew);
            if (wasHidden) {
                liveCaretHandler.removeCallbacks(liveCaretBlink);
                liveCaretHandler.postDelayed(liveCaretBlink, 480L);
            }
            captionScrollView.post(() -> captionScrollView.fullScroll(View.FOCUS_DOWN));
        } else if (liveTextView.getVisibility() == View.VISIBLE) {
            liveTextView.setVisibility(View.GONE);
            liveCaretHandler.removeCallbacks(liveCaretBlink);
            liveText = "";
        }
        if (!liveDictation) replyView.setVisibility(View.VISIBLE);
        if (liveDictation) {
            // Canlı yazı yukarıda çizildi.
        } else if (!snapshot.reply.isEmpty()) {
            replyView.setText(snapshot.reply);
        } else if (snapshot.phase == WatchSessionHub.Phase.LISTENING
                || snapshot.phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN) {
            replyView.setText("Konuşmayı bitirince otomatik gönderilir; hemen göndermek için küreye dokun.");
        } else if (snapshot.phase == WatchSessionHub.Phase.UNPAIRED) {
            replyView.setText("Telefonunda Sovra uygulamasını açtığında saatin otomatik eşleşir.");
        } else {
            replyView.setText("“Hey Sovra” de veya küreye dokun.");
        }

        if (activePage == 1) {
            rebuildTasksList(snapshot.tasks);
        } else if (activePage == 2) {
            refreshControlButtons();
        }
    }

    @Override
    public void onAudioLevelChanged(float level) {
        orbView.setAudioLevel(level);
    }

    private GradientDrawable pillDrawable(int fillColor, int strokeColor, int radiusPx) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fillColor);
        d.setCornerRadius(radiusPx);
        d.setStroke(Math.max(1, dp(1)), strokeColor);
        return d;
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    /** Canlı yazıyı çizer: önceki kelimeler beyaz, son kelime turkuaz ve kalın, sonda imleç. */
    private void renderLiveText(String raw, boolean grew) {
        if (liveTextView == null) return;
        String live = raw == null ? "" : raw.trim().replaceAll("\\s+", " ");
        if (live.length() > 72) {
            String tail = live.substring(live.length() - 72);
            int cut = tail.indexOf(' ');
            live = "…" + (cut > 0 && cut < 20 ? tail.substring(cut + 1) : tail);
        }
        float sp = live.length() <= 16 ? 18f : live.length() <= 32 ? 15.5f : live.length() <= 52 ? 13.5f : 12.5f;
        liveTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);

        int accent = Color.rgb(56, 189, 248);
        SpannableStringBuilder sb = new SpannableStringBuilder();
        int lastSpace = live.lastIndexOf(' ');
        String head = lastSpace >= 0 ? live.substring(0, lastSpace + 1) : "";
        String last = lastSpace >= 0 ? live.substring(lastSpace + 1) : live;
        sb.append(head);
        sb.setSpan(new ForegroundColorSpan(Color.rgb(226, 232, 240)), 0, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        int s0 = sb.length();
        sb.append(last);
        sb.setSpan(new ForegroundColorSpan(accent), s0, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        sb.setSpan(new StyleSpan(Typeface.BOLD), s0, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        int c0 = sb.length();
        sb.append(" ▍");
        sb.setSpan(
                new ForegroundColorSpan(liveCaretOn ? accent : Color.argb(40, 56, 189, 248)),
                c0,
                sb.length(),
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        liveTextView.setText(sb);
        if (grew) {
            // Yeni kelime gelince yumuşak bir parlama.
            liveTextView.animate().cancel();
            liveTextView.setAlpha(0.55f);
            liveTextView.setScaleX(0.97f);
            liveTextView.setScaleY(0.97f);
            liveTextView.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(160L).start();
        }
    }
}
