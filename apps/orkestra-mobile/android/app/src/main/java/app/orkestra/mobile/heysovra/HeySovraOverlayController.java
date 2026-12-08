package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import app.orkestra.mobile.R;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android sistem geneli (diğer uygulamaların üstünde) aşağıdan yukarıya açılan,
 * göz yormayan sade koyu cam "Hey Sovra" kayan alt paneli (`TYPE_APPLICATION_OVERLAY`).
 * Pasif aşamalarda `FLAG_NOT_FOCUSABLE` ile açık uygulamanın odağını çalmaz; yalnızca kullanıcı
 * metin kutusuna dokunduğunda odaklanabilir olur ve gönder/kapat/geri tuşuyla odağı ve klavyeyi bırakır.
 */
public final class HeySovraOverlayController {
    private static final String TAG = "HeySovraOverlay";

    public interface Callback {
        void onSendTypedText(String text, List<HeySovraContextCapture.Attachment> attachments);
        void onMicPressed();
        void onDismissedByUser();
        void onOpenConversation(String hostId, String conversationId);
        void onCaptureScreenRequested();
        void onReadClipboardRequested();
        void onResolveConfirmation(String id, boolean approved);
        void onResolvePermission(String requestId, String conversationId, boolean approved);
    }

    private final Context context;
    private final Handler mainHandler;
    private final WindowManager windowManager;
    private final InputMethodManager inputMethodManager;
    private final Callback callback;
    private final HeySovraOverlayState state = new HeySovraOverlayState();
    private final AtomicBoolean userComposingText = new AtomicBoolean(false);

    private OverlayRootLayout overlayRoot;
    private LinearLayout cardContainer;
    private View accentBar;
    private View statusDot;
    private TextView hostBadgeView;
    private TextView statusTextView;
    private ScrollView messagesScrollView;
    private LinearLayout messagesListLayout;
    private TextView emptyHintView;
    private TextView livePartialTextView;
    private TextView streamingReplyTextView;
    private LinearLayout approvalsContainer;
    private LinearLayout contextRowLayout;
    private LinearLayout attachmentChipsLayout;
    private TextView screenCaptureButton;
    private TextView clipboardButton;
    private EditText inputEditText;
    private View micPulseRing;
    private ImageButton micButton;
    private ImageButton sendButton;
    private volatile long lastAudioLevelEmitMs = 0L;
    private volatile float lastEmittedAudioLevel = 0f;

    private WindowManager.LayoutParams activeLayoutParams;
    private boolean windowFocusable = false;
    private boolean attached = false;
    private boolean dismissing = false;
    private int bottomInsetPx = 0;
    private OnBackInvokedCallback backInvokedCallback;
    private final Runnable scheduledAutoDismiss = () -> dismissAnimatedInternal(false);

    private final class OverlayRootLayout extends FrameLayout {
        OverlayRootLayout(Context ctx) {
            super(ctx);
        }

        @Override
        public boolean dispatchKeyEvent(KeyEvent event) {
            if (event != null && event.getKeyCode() == KeyEvent.KEYCODE_BACK) {
                if (event.getAction() == KeyEvent.ACTION_UP) {
                    dismissAnimatedInternal(true);
                }
                return true;
            }
            return super.dispatchKeyEvent(event);
        }

        @Override
        protected void onConfigurationChanged(Configuration newConfig) {
            super.onConfigurationChanged(newConfig);
            updateLayoutForConfigurationOnMain();
        }
    }

    public HeySovraOverlayController(Context context, Handler mainHandler, Callback callback) {
        this.context = context.getApplicationContext();
        this.mainHandler = mainHandler != null ? mainHandler : new Handler(Looper.getMainLooper());
        this.windowManager = (WindowManager) this.context.getSystemService(Context.WINDOW_SERVICE);
        this.inputMethodManager = (InputMethodManager) this.context.getSystemService(Context.INPUT_METHOD_SERVICE);
        this.callback = callback;
    }

    public boolean canDrawOverlays() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return Settings.canDrawOverlays(context);
    }

    public boolean isAttached() {
        return attached;
    }

    public boolean isShowingOrPending() {
        return state.isVisible() || attached;
    }

    /** Her iş parçacığından (ör. `heysovra-audio-vad`) güvenle okunabilir. */
    public boolean isUserComposingText() {
        return userComposingText.get();
    }

    public void setActiveHostName(String hostName) {
        state.setHostName(hostName);
        mainHandler.post(() -> {
            if (attached) {
                renderHostBadgeOnMain();
            }
        });
    }

    public void showListeningSession(boolean resetConversation) {
        mainHandler.removeCallbacks(scheduledAutoDismiss);
        if (resetConversation) {
            state.clear();
        }
        state.setVisible(true);
        state.setPhase(HeySovraOverlayState.Phase.LISTENING, "");
        mainHandler.post(() -> {
            if (!canDrawOverlays()) return;
            ensureAttachedAndAnimateIn();
            if (resetConversation) {
                hideKeyboardAndClearFocusOnMain(true);
            }
            renderStateOnMain();
        });
    }

    public void setPhase(HeySovraOverlayState.Phase phase, String errorMessage) {
        state.setPhase(phase, errorMessage);
        if (phase != HeySovraOverlayState.Phase.LISTENING) {
            lastEmittedAudioLevel = 0f;
        }
        mainHandler.post(() -> {
            if (attached) {
                if (!userComposingText.get()) {
                    setWindowFocusableOnMain(false);
                }
                renderStateOnMain();
            }
        });
    }

    /** Kayıt sırasında normalize edilmiş ses düzeyini (0..1) kısarak monokrom nabız halkasına yansıtır. */
    public void setAudioLevel(float level) {
        float clamped = HeySovraOverlayState.clampAudioLevel(level);
        long now = System.currentTimeMillis();
        if (!HeySovraOverlayState.shouldEmitAudioLevel(
                now, lastAudioLevelEmitMs, lastEmittedAudioLevel, clamped)) {
            return;
        }
        lastAudioLevelEmitMs = now;
        lastEmittedAudioLevel = clamped;
        state.setAudioLevel(clamped);
        mainHandler.post(() -> applyAudioLevelPulseOnMain(clamped));
    }

    private void applyAudioLevelPulseOnMain(float level) {
        if (micPulseRing == null) return;
        boolean listening = state.getPhase() == HeySovraOverlayState.Phase.LISTENING;
        if (!listening || level <= 0.01f) {
            micPulseRing.setScaleX(1f);
            micPulseRing.setScaleY(1f);
            micPulseRing.setAlpha(listening ? 0.16f : 0f);
            return;
        }
        float scale = 1.0f + level * 0.36f;
        float alpha = 0.18f + level * 0.44f;
        micPulseRing.setScaleX(scale);
        micPulseRing.setScaleY(scale);
        micPulseRing.setAlpha(Math.min(0.65f, alpha));
    }

    public void appendUserMessage(String text) {
        state.appendUserMessage(text);
        mainHandler.post(() -> {
            if (attached) {
                renderStateOnMain();
            }
        });
    }

    /** Canlı SpeechRecognizer ara metnini kayan panelde anlık balon olarak gösterir. */
    public void setLivePartialTranscript(String partial) {
        state.setLivePartialTranscript(partial);
        mainHandler.post(() -> {
            if (!attached) return;
            String current = state.getLivePartialTranscript();
            if (!current.isEmpty() && livePartialTextView != null) {
                livePartialTextView.setText(current);
                updateMessagesScrollHeightOnMain();
                return;
            }
            renderStateOnMain();
        });
    }

    /** Hydrogen `reply-delta` canlı yanıt metnini kayan panelde yerinde günceller. */
    public void setStreamingReplyDelta(String turnId, String text) {
        state.setStreamingReplyDelta(turnId, text);
        mainHandler.post(() -> {
            if (!attached) return;
            String current = state.getStreamingReplyText();
            if (!current.isEmpty() && streamingReplyTextView != null) {
                streamingReplyTextView.setText(current);
                updateMessagesScrollHeightOnMain();
                return;
            }
            renderStateOnMain();
        });
    }

    public void clearStreamingReply() {
        state.clearStreamingReply();
        mainHandler.post(() -> {
            if (attached) {
                renderStateOnMain();
            }
        });
    }

    public void appendAssistantReply(
            String replyText,
            String hostId,
            String conversationId,
            String projectName,
            String taskTitle) {
        state.appendAssistantMessage(replyText, hostId, conversationId, projectName, taskTitle);
        mainHandler.post(() -> {
            if (attached) {
                renderStateOnMain();
            }
        });
    }

    public void addAttachment(HeySovraContextCapture.Attachment attachment) {
        state.addOrReplaceAttachment(attachment);
        mainHandler.post(() -> {
            if (attached) {
                cancelScheduledAutoDismiss();
                renderStateOnMain();
            }
        });
    }

    public List<HeySovraContextCapture.Attachment> takePendingAttachments() {
        List<HeySovraContextCapture.Attachment> items = state.takeAttachments();
        mainHandler.post(() -> {
            if (attached) {
                renderContextRowOnMain();
                updateSendButtonState();
            }
        });
        return items;
    }

    public void setApprovalState(
            HeySovraHostRpc.PendingConfirmation confirmation,
            List<HeySovraHostRpc.PendingPermission> permissions) {
        state.setApprovalState(confirmation, permissions);
        mainHandler.post(() -> {
            if (attached) {
                if (state.hasPendingApprovals()) {
                    cancelScheduledAutoDismiss();
                }
                renderStateOnMain();
            }
        });
    }

    public boolean hasPendingApprovals() {
        return state.hasPendingApprovals();
    }

    /** Ekran görüntüsü alınırken kayan paneli kısa süre (150 ms) görünmez yapar. */
    public void hideForScreenshotAndRun(long delayMs, Runnable afterHidden) {
        mainHandler.post(() -> {
            cancelScheduledAutoDismiss();
            if (attached && overlayRoot != null) {
                overlayRoot.setVisibility(View.INVISIBLE);
                overlayRoot.setAlpha(0f);
            }
            mainHandler.postDelayed(() -> {
                if (afterHidden != null) afterHidden.run();
            }, Math.max(80L, delayMs));
        });
    }

    public void restoreAfterScreenshot() {
        mainHandler.post(() -> {
            if (attached && overlayRoot != null) {
                overlayRoot.setVisibility(View.VISIBLE);
                overlayRoot.setAlpha(1f);
                renderStateOnMain();
            }
        });
    }

    public void showTransientNotice(String message) {
        if (message == null || message.trim().isEmpty()) return;
        state.setPhase(HeySovraOverlayState.Phase.ERROR, message.trim());
        mainHandler.post(() -> {
            if (attached) {
                renderStateOnMain();
            }
        });
    }

    public void scheduleAutoDismiss(long delayMs) {
        mainHandler.removeCallbacks(scheduledAutoDismiss);
        mainHandler.postDelayed(scheduledAutoDismiss, Math.max(250L, delayMs));
    }

    public void cancelScheduledAutoDismiss() {
        mainHandler.removeCallbacks(scheduledAutoDismiss);
    }

    public void dismiss() {
        mainHandler.removeCallbacks(scheduledAutoDismiss);
        mainHandler.post(() -> dismissAnimatedInternal(false));
    }

    public void dismissImmediate() {
        mainHandler.removeCallbacks(scheduledAutoDismiss);
        state.setVisible(false);
        userComposingText.set(false);
        if (Looper.myLooper() == mainHandler.getLooper()) {
            detachNow();
        } else {
            mainHandler.post(this::detachNow);
        }
    }

    private void ensureAttachedAndAnimateIn() {
        if (windowManager == null || !canDrawOverlays()) return;
        if (overlayRoot == null) {
            buildViews();
        }
        dismissing = false;
        if (!attached) {
            try {
                activeLayoutParams = buildLayoutParams(false);
                windowFocusable = false;
                windowManager.addView(overlayRoot, activeLayoutParams);
                attached = true;
                registerBackInvokedCallbackOnMain();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT_WATCH) {
                    overlayRoot.requestApplyInsets();
                }
                if (cardContainer != null) {
                    cardContainer.setAlpha(0f);
                    cardContainer.setTranslationY(dp(44));
                    cardContainer.animate()
                            .alpha(1f)
                            .translationY(0f)
                            .setDuration(240L)
                            .setInterpolator(new DecelerateInterpolator(1.6f))
                            .start();
                }
            } catch (Throwable error) {
                attached = false;
                Log.w(TAG, "addView failed: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            }
        } else if (cardContainer != null) {
            cardContainer.animate().cancel();
            cardContainer.setAlpha(1f);
            cardContainer.setTranslationY(0f);
        }
    }

    private void dismissAnimatedInternal(boolean notifyCallback) {
        state.setVisible(false);
        hideKeyboardAndClearFocusOnMain(true);
        if (!attached || overlayRoot == null) {
            if (notifyCallback && callback != null) callback.onDismissedByUser();
            return;
        }
        if (dismissing) return;
        dismissing = true;
        if (cardContainer != null) {
            cardContainer.animate().cancel();
            cardContainer.animate()
                    .alpha(0f)
                    .translationY(dp(36))
                    .setDuration(180L)
                    .setInterpolator(new AccelerateInterpolator(1.3f))
                    .withEndAction(() -> {
                        dismissing = false;
                        detachNow();
                    })
                    .start();
        } else {
            detachNow();
        }
        if (notifyCallback && callback != null) {
            callback.onDismissedByUser();
        }
    }

    private void detachNow() {
        mainHandler.removeCallbacks(scheduledAutoDismiss);
        hideKeyboardAndClearFocusOnMain(true);
        unregisterBackInvokedCallbackOnMain();
        if (attached && windowManager != null && overlayRoot != null) {
            try {
                windowManager.removeViewImmediate(overlayRoot);
            } catch (Throwable ignored) {
            }
        }
        attached = false;
        dismissing = false;
        windowFocusable = false;
        userComposingText.set(false);
    }

    private void registerBackInvokedCallbackOnMain() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || overlayRoot == null) return;
        try {
            OnBackInvokedDispatcher dispatcher = overlayRoot.findOnBackInvokedDispatcher();
            if (dispatcher == null) return;
            if (backInvokedCallback == null) {
                backInvokedCallback = () -> dismissAnimatedInternal(true);
            }
            dispatcher.registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, backInvokedCallback);
        } catch (Throwable ignored) {
        }
    }

    private void unregisterBackInvokedCallbackOnMain() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || overlayRoot == null
                || backInvokedCallback == null) {
            return;
        }
        try {
            OnBackInvokedDispatcher dispatcher = overlayRoot.findOnBackInvokedDispatcher();
            if (dispatcher != null) {
                dispatcher.unregisterOnBackInvokedCallback(backInvokedCallback);
            }
        } catch (Throwable ignored) {
        }
    }

    private void setWindowFocusableOnMain(boolean focusable) {
        if (!attached || overlayRoot == null || activeLayoutParams == null || windowManager == null) {
            windowFocusable = focusable;
            return;
        }
        if (windowFocusable == focusable) return;
        if (focusable) {
            activeLayoutParams.flags &= ~WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
        } else {
            activeLayoutParams.flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
        }
        windowFocusable = focusable;
        try {
            windowManager.updateViewLayout(overlayRoot, activeLayoutParams);
        } catch (Throwable ignored) {
        }
    }

    private void hideKeyboardAndClearFocusOnMain(boolean clearText) {
        if (inputEditText != null) {
            if (clearText) {
                Editable current = inputEditText.getText();
                if (current != null && current.length() > 0) {
                    inputEditText.setText("");
                }
            }
            inputEditText.clearFocus();
            if (inputMethodManager != null && inputEditText.getWindowToken() != null) {
                try {
                    inputMethodManager.hideSoftInputFromWindow(inputEditText.getWindowToken(), 0);
                } catch (Throwable ignored) {
                }
            }
        }
        setWindowFocusableOnMain(false);
        updateUserComposingOnMain();
        renderApprovalsOnMain();
        renderContextRowOnMain();
        updateSendButtonState();
    }

    private void updateUserComposingOnMain() {
        EditText edit = inputEditText;
        if (edit == null) {
            userComposingText.set(false);
            return;
        }
        Editable txt = edit.getText();
        boolean hasText = txt != null && !txt.toString().trim().isEmpty();
        boolean composing = windowFocusable && (edit.hasFocus() || hasText);
        userComposingText.set(composing);
    }

    private void updateLayoutForConfigurationOnMain() {
        if (!attached || overlayRoot == null || activeLayoutParams == null || windowManager == null) return;
        DisplayMetrics metrics = context.getResources().getDisplayMetrics();
        int widthPx = Math.min(metrics.widthPixels - dp(20), dp(460));
        activeLayoutParams.width = Math.max(dp(280), widthPx);
        try {
            windowManager.updateViewLayout(overlayRoot, activeLayoutParams);
        } catch (Throwable ignored) {
        }
        renderStateOnMain();
    }

    private WindowManager.LayoutParams buildLayoutParams(boolean focusable) {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        int flags = WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN;
        if (!focusable) {
            flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
        }

        DisplayMetrics metrics = context.getResources().getDisplayMetrics();
        int widthPx = Math.min(metrics.widthPixels - dp(20), dp(460));
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                Math.max(dp(280), widthPx),
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                flags,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        params.y = dp(14);
        params.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                | WindowManager.LayoutParams.SOFT_INPUT_STATE_HIDDEN;
        return params;
    }

    private void buildViews() {
        overlayRoot = new OverlayRootLayout(context);
        overlayRoot.setClipChildren(false);
        overlayRoot.setClipToPadding(false);
        overlayRoot.setFocusableInTouchMode(true);
        overlayRoot.setOnApplyWindowInsetsListener((v, insets) -> {
            int bottom = 0;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Insets barsAndIme = insets.getInsets(
                        WindowInsets.Type.navigationBars() | WindowInsets.Type.ime());
                bottom = Math.max(0, barsAndIme.bottom);
            } else {
                @SuppressWarnings("deprecation")
                int deprecatedBottom = insets.getSystemWindowInsetBottom();
                bottom = Math.max(0, deprecatedBottom);
            }
            bottomInsetPx = bottom;
            v.setPadding(0, 0, 0, bottomInsetPx);
            return insets;
        });
        overlayRoot.setOnTouchListener((v, event) -> {
            if (event.getAction() == MotionEvent.ACTION_OUTSIDE) {
                if (userComposingText.get()) {
                    hideKeyboardAndClearFocusOnMain(false);
                }
                if (HeySovraOverlayState.shouldDismissOnOutsideTouch(
                                state.getPhase(), state.hasPendingApprovals())
                        && !userComposingText.get()) {
                    dismissAnimatedInternal(true);
                    return true;
                }
            }
            return false;
        });

        cardContainer = new LinearLayout(context);
        cardContainer.setOrientation(LinearLayout.VERTICAL);
        cardContainer.setPadding(dp(14), dp(10), dp(14), dp(12));
        cardContainer.setElevation(dp(14));
        cardContainer.setBackground(makeRoundedDrawable(
                Color.parseColor("#F211141C"),
                dp(24),
                dp(1),
                Color.parseColor("#26FFFFFF")));
        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT);
        overlayRoot.addView(cardContainer, cardLp);

        // Üst aksan çubuğu
        accentBar = new View(context);
        accentBar.setBackground(makeRoundedDrawable(Color.parseColor("#5EEAD4"), dp(3), 0, 0));
        LinearLayout.LayoutParams accentLp = new LinearLayout.LayoutParams(dp(42), dp(3.5f));
        accentLp.gravity = Gravity.CENTER_HORIZONTAL;
        accentLp.bottomMargin = dp(10);
        cardContainer.addView(accentBar, accentLp);

        // Başlık satırı
        LinearLayout header = new LinearLayout(context);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams headerLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        headerLp.bottomMargin = dp(8);

        ImageView iconView = new ImageView(context);
        iconView.setImageResource(R.mipmap.ic_launcher_round);
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(26), dp(26));
        iconLp.rightMargin = dp(9);
        header.addView(iconView, iconLp);

        LinearLayout titleCol = new LinearLayout(context);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams titleColLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);

        LinearLayout titleRow = new LinearLayout(context);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView titleView = new TextView(context);
        titleView.setText("Hey Sovra");
        titleView.setTextColor(Color.parseColor("#F8FAFC"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleRow.addView(titleView);

        hostBadgeView = new TextView(context);
        hostBadgeView.setTextColor(Color.parseColor("#BAE6FD"));
        hostBadgeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        hostBadgeView.setTypeface(Typeface.DEFAULT_BOLD);
        hostBadgeView.setPadding(dp(7), dp(2), dp(7), dp(2));
        hostBadgeView.setMaxLines(1);
        hostBadgeView.setEllipsize(TextUtils.TruncateAt.END);
        hostBadgeView.setBackground(makeRoundedDrawable(
                Color.parseColor("#1D2A3D"), dp(9), dp(1), Color.parseColor("#3838BDF8")));
        hostBadgeView.setVisibility(View.GONE);
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        badgeLp.leftMargin = dp(7);
        titleRow.addView(hostBadgeView, badgeLp);

        titleCol.addView(titleRow);

        LinearLayout statusRow = new LinearLayout(context);
        statusRow.setOrientation(LinearLayout.HORIZONTAL);
        statusRow.setGravity(Gravity.CENTER_VERTICAL);

        statusDot = new View(context);
        statusDot.setBackground(makeCircleDrawable(Color.parseColor("#34D399")));
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(6), dp(6));
        dotLp.rightMargin = dp(6);
        statusRow.addView(statusDot, dotLp);

        statusTextView = new TextView(context);
        statusTextView.setText("Dinliyorum…");
        statusTextView.setTextColor(Color.parseColor("#7DD3FC"));
        statusTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        statusRow.addView(statusTextView);

        titleCol.addView(statusRow);
        header.addView(titleCol, titleColLp);

        TextView closeBtn = new TextView(context);
        closeBtn.setText("✕");
        closeBtn.setGravity(Gravity.CENTER);
        closeBtn.setTextColor(Color.parseColor("#CBD5E1"));
        closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        closeBtn.setBackground(makeCircleDrawable(Color.parseColor("#18FFFFFF")));
        closeBtn.setContentDescription("Kapat");
        closeBtn.setOnClickListener(v -> dismissAnimatedInternal(true));
        LinearLayout.LayoutParams closeLp = new LinearLayout.LayoutParams(dp(30), dp(30));
        header.addView(closeBtn, closeLp);

        cardContainer.addView(header, headerLp);

        // Mesaj listesi
        messagesScrollView = new ScrollView(context);
        messagesScrollView.setVerticalScrollBarEnabled(false);
        LinearLayout.LayoutParams scrollLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        scrollLp.bottomMargin = dp(10);

        messagesListLayout = new LinearLayout(context);
        messagesListLayout.setOrientation(LinearLayout.VERTICAL);
        messagesListLayout.setPadding(0, dp(2), 0, dp(2));
        messagesScrollView.addView(messagesListLayout, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT));
        cardContainer.addView(messagesScrollView, scrollLp);

        emptyHintView = new TextView(context);
        emptyHintView.setText("Dinliyorum… konuşabilir ya da aşağıdan yazabilirsin.");
        emptyHintView.setTextColor(Color.parseColor("#94A3B8"));
        emptyHintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        emptyHintView.setGravity(Gravity.CENTER);
        emptyHintView.setPadding(dp(8), dp(14), dp(8), dp(14));

        // Bekleyen güvenlik onayı & ajan izin kartları konteyneri (monokrom)
        approvalsContainer = new LinearLayout(context);
        approvalsContainer.setOrientation(LinearLayout.VERTICAL);
        approvalsContainer.setVisibility(View.GONE);
        LinearLayout.LayoutParams approvalsLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        approvalsLp.bottomMargin = dp(8);
        cardContainer.addView(approvalsContainer, approvalsLp);

        // Bağlam ekleme çubuğu: Ekran + Pano monokrom düğmeleri ve ekli çipler
        contextRowLayout = new LinearLayout(context);
        contextRowLayout.setOrientation(LinearLayout.HORIZONTAL);
        contextRowLayout.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams contextRowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        contextRowLp.bottomMargin = dp(8);

        screenCaptureButton = makeMonochromeChipButton("Ekran");
        screenCaptureButton.setContentDescription("Ekran görüntüsü ekle");
        screenCaptureButton.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            hideKeyboardAndClearFocusOnMain(false);
            if (callback != null) callback.onCaptureScreenRequested();
        });
        LinearLayout.LayoutParams screenBtnLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        screenBtnLp.rightMargin = dp(6);
        contextRowLayout.addView(screenCaptureButton, screenBtnLp);

        clipboardButton = makeMonochromeChipButton("Pano");
        clipboardButton.setContentDescription("Panodaki metni ekle");
        clipboardButton.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) callback.onReadClipboardRequested();
        });
        LinearLayout.LayoutParams clipBtnLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        clipBtnLp.rightMargin = dp(8);
        contextRowLayout.addView(clipboardButton, clipBtnLp);

        attachmentChipsLayout = new LinearLayout(context);
        attachmentChipsLayout.setOrientation(LinearLayout.HORIZONTAL);
        attachmentChipsLayout.setGravity(Gravity.CENTER_VERTICAL);
        contextRowLayout.addView(attachmentChipsLayout, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        cardContainer.addView(contextRowLayout, contextRowLp);

        // Alt giriş çubuğu
        LinearLayout composer = new LinearLayout(context);
        composer.setOrientation(LinearLayout.HORIZONTAL);
        composer.setGravity(Gravity.CENTER_VERTICAL);
        composer.setPadding(dp(12), dp(5), dp(6), dp(5));
        composer.setBackground(makeRoundedDrawable(
                Color.parseColor("#1A1F2B"),
                dp(20),
                dp(1),
                Color.parseColor("#24FFFFFF")));

        inputEditText = new EditText(context);
        inputEditText.setHint("Yaz veya konuş…");
        inputEditText.setHintTextColor(Color.parseColor("#7C8B9E"));
        inputEditText.setTextColor(Color.parseColor("#F8FAFC"));
        inputEditText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        inputEditText.setBackground(null);
        inputEditText.setMaxLines(3);
        inputEditText.setImeOptions(EditorInfo.IME_ACTION_SEND);
        inputEditText.setInputType(android.text.InputType.TYPE_CLASS_TEXT
                | android.text.InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                | android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        inputEditText.setPadding(0, dp(6), dp(6), dp(6));
        inputEditText.setOnTouchListener((v, event) -> {
            if (event.getAction() == MotionEvent.ACTION_DOWN || event.getAction() == MotionEvent.ACTION_UP) {
                cancelScheduledAutoDismiss();
                setWindowFocusableOnMain(true);
                v.requestFocus();
                userComposingText.set(true);
                if (event.getAction() == MotionEvent.ACTION_UP && inputMethodManager != null) {
                    v.post(() -> {
                        try {
                            inputMethodManager.showSoftInput(v, InputMethodManager.SHOW_IMPLICIT);
                        } catch (Throwable ignored) {
                        }
                    });
                }
            }
            return false;
        });
        inputEditText.setOnFocusChangeListener((v, hasFocus) -> {
            if (hasFocus) {
                cancelScheduledAutoDismiss();
            } else if (inputEditText.getText() == null
                    || inputEditText.getText().toString().trim().isEmpty()) {
                setWindowFocusableOnMain(false);
            }
            updateUserComposingOnMain();
        });
        inputEditText.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND) {
                submitTypedMessage();
                return true;
            }
            return false;
        });
        inputEditText.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
                if (s != null && s.length() > 0) {
                    cancelScheduledAutoDismiss();
                }
                updateUserComposingOnMain();
                updateSendButtonState();
            }

            @Override
            public void afterTextChanged(Editable s) {}
        });
        LinearLayout.LayoutParams inputLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        composer.addView(inputEditText, inputLp);

        FrameLayout micSlot = new FrameLayout(context);
        micSlot.setClipChildren(false);
        micSlot.setClipToPadding(false);

        micPulseRing = new View(context);
        GradientDrawable pulseDrawable = new GradientDrawable();
        pulseDrawable.setShape(GradientDrawable.OVAL);
        pulseDrawable.setColor(Color.parseColor("#24E2E8F0"));
        pulseDrawable.setStroke(dp(1.5f), Color.parseColor("#88E2E8F0"));
        micPulseRing.setBackground(pulseDrawable);
        micPulseRing.setAlpha(0f);
        FrameLayout.LayoutParams ringLp = new FrameLayout.LayoutParams(dp(34), dp(34));
        ringLp.gravity = Gravity.CENTER;
        micSlot.addView(micPulseRing, ringLp);

        micButton = new ImageButton(context);
        micButton.setImageResource(android.R.drawable.ic_btn_speak_now);
        micButton.setColorFilter(Color.WHITE);
        micButton.setContentDescription("Mikrofonu başlat");
        micButton.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        micButton.setPadding(dp(7), dp(7), dp(7), dp(7));
        micButton.setBackground(makeCircleDrawable(Color.parseColor("#263042")));
        micButton.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            hideKeyboardAndClearFocusOnMain(false);
            if (callback != null) callback.onMicPressed();
        });
        FrameLayout.LayoutParams micInnerLp = new FrameLayout.LayoutParams(dp(34), dp(34));
        micInnerLp.gravity = Gravity.CENTER;
        micSlot.addView(micButton, micInnerLp);

        LinearLayout.LayoutParams micLp = new LinearLayout.LayoutParams(dp(42), dp(42));
        micLp.rightMargin = dp(4);
        composer.setClipChildren(false);
        composer.setClipToPadding(false);
        composer.addView(micSlot, micLp);

        sendButton = new ImageButton(context);
        sendButton.setImageResource(android.R.drawable.ic_menu_send);
        sendButton.setColorFilter(Color.parseColor("#0B111D"));
        sendButton.setContentDescription("Gönder");
        sendButton.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        sendButton.setPadding(dp(7), dp(7), dp(7), dp(7));
        sendButton.setBackground(makeCircleDrawable(Color.parseColor("#7DD3FC")));
        sendButton.setOnClickListener(v -> submitTypedMessage());
        LinearLayout.LayoutParams sendLp = new LinearLayout.LayoutParams(dp(34), dp(34));
        composer.addView(sendButton, sendLp);

        cardContainer.addView(composer, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
    }

    private void submitTypedMessage() {
        if (inputEditText == null) return;
        String text = inputEditText.getText() != null ? inputEditText.getText().toString().trim() : "";
        List<HeySovraContextCapture.Attachment> attachments = state.takeAttachments();
        if (text.isEmpty() && attachments.isEmpty()) return;
        String effectiveText = !text.isEmpty()
                ? text
                : (HeySovraContextCapture.KIND_CLIPBOARD.equals(attachments.get(0).kind)
                        ? "Panodaki metni incele"
                        : "Bu ekranı incele");
        hideKeyboardAndClearFocusOnMain(true);
        renderContextRowOnMain();
        if (callback != null) {
            callback.onSendTypedText(effectiveText, attachments);
        }
    }

    private void updateSendButtonState() {
        if (sendButton == null || inputEditText == null) return;
        Editable txt = inputEditText.getText();
        boolean hasText = txt != null && !txt.toString().trim().isEmpty();
        boolean enabled = hasText || state.hasAttachments();
        sendButton.setEnabled(enabled);
        sendButton.setAlpha(enabled ? 1f : 0.35f);
    }

    private TextView makeMonochromeChipButton(String label) {
        TextView btn = new TextView(context);
        btn.setText(label);
        btn.setTextColor(Color.parseColor("#E2E8F0"));
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setPadding(dp(10), dp(5), dp(10), dp(5));
        btn.setBackground(makeRoundedDrawable(
                Color.parseColor("#1D222D"), dp(12), dp(1), Color.parseColor("#2E3646")));
        return btn;
    }

    private void renderContextRowOnMain() {
        if (attachmentChipsLayout == null) return;
        attachmentChipsLayout.removeAllViews();
        List<HeySovraContextCapture.Attachment> items = state.snapshotAttachments();
        for (HeySovraContextCapture.Attachment item : items) {
            String chipLabel;
            if (HeySovraContextCapture.KIND_SCREENSHOT.equals(item.kind)) {
                chipLabel = "Ekran eklendi ✕";
            } else if (HeySovraContextCapture.KIND_CLIPBOARD.equals(item.kind)) {
                chipLabel = "Pano eklendi ✕";
            } else {
                chipLabel = "Görsel eklendi ✕";
            }
            TextView chip = new TextView(context);
            chip.setText(chipLabel);
            chip.setTextColor(Color.parseColor("#F8FAFC"));
            chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
            chip.setTypeface(Typeface.DEFAULT_BOLD);
            chip.setMaxLines(1);
            chip.setEllipsize(TextUtils.TruncateAt.END);
            chip.setPadding(dp(9), dp(4), dp(9), dp(4));
            chip.setBackground(makeRoundedDrawable(
                    Color.parseColor("#2B3342"), dp(12), dp(1), Color.parseColor("#526078")));
            chip.setOnClickListener(v -> {
                state.removeAttachment(item.kind);
                renderContextRowOnMain();
                updateSendButtonState();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            lp.rightMargin = dp(6);
            attachmentChipsLayout.addView(chip, lp);
        }
    }

    private void renderApprovalsOnMain() {
        if (approvalsContainer == null) return;
        approvalsContainer.removeAllViews();
        HeySovraHostRpc.PendingConfirmation conf = state.getPendingConfirmation();
        List<HeySovraHostRpc.PendingPermission> perms = state.snapshotPendingPermissions();
        if (conf == null && perms.isEmpty()) {
            approvalsContainer.setVisibility(View.GONE);
            return;
        }
        approvalsContainer.setVisibility(View.VISIBLE);
        if (conf != null) {
            approvalsContainer.addView(buildConfirmationCard(conf));
        }
        for (HeySovraHostRpc.PendingPermission perm : perms) {
            approvalsContainer.addView(buildPermissionCard(perm));
        }
    }

    private View buildConfirmationCard(HeySovraHostRpc.PendingConfirmation conf) {
        LinearLayout card = new LinearLayout(context);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(12), dp(10), dp(12), dp(10));
        card.setBackground(makeRoundedDrawable(
                Color.parseColor("#181C24"), dp(14), dp(1), Color.parseColor("#3B4454")));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(6);
        card.setLayoutParams(cardLp);

        TextView badge = new TextView(context);
        badge.setText("GÜVENLİK ONAYI");
        badge.setTextColor(Color.parseColor("#CBD5E1"));
        badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(badge);

        TextView summary = new TextView(context);
        summary.setText(conf.summary);
        summary.setTextColor(Color.parseColor("#F8FAFC"));
        summary.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        summary.setMaxLines(3);
        summary.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams sumLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        sumLp.topMargin = dp(3);
        card.addView(summary, sumLp);

        LinearLayout actions = new LinearLayout(context);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams actionsLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        actionsLp.topMargin = dp(8);

        TextView approveBtn = makeApprovalActionButton("Onayla", true);
        approveBtn.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) callback.onResolveConfirmation(conf.id, true);
        });
        LinearLayout.LayoutParams approveLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        approveLp.rightMargin = dp(6);
        actions.addView(approveBtn, approveLp);

        TextView cancelBtn = makeApprovalActionButton("İptal", false);
        cancelBtn.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) callback.onResolveConfirmation(conf.id, false);
        });
        actions.addView(cancelBtn, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        card.addView(actions, actionsLp);
        return card;
    }

    private View buildPermissionCard(HeySovraHostRpc.PendingPermission perm) {
        LinearLayout card = new LinearLayout(context);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(12), dp(10), dp(12), dp(10));
        card.setBackground(makeRoundedDrawable(
                Color.parseColor("#181C24"), dp(14), dp(1), Color.parseColor("#3B4454")));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(6);
        card.setLayoutParams(cardLp);

        TextView badge = new TextView(context);
        String header = perm.projectName.isEmpty() ? "AJAN İZİN İSTEĞİ" : perm.projectName.toUpperCase() + " · İZİN";
        badge.setText(header);
        badge.setTextColor(Color.parseColor("#CBD5E1"));
        badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(badge);

        TextView title = new TextView(context);
        title.setText(perm.title);
        title.setTextColor(Color.parseColor("#F8FAFC"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setMaxLines(2);
        title.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        titleLp.topMargin = dp(3);
        card.addView(title, titleLp);

        if (!perm.detail.isEmpty()) {
            TextView detail = new TextView(context);
            detail.setText(perm.detail);
            detail.setTextColor(Color.parseColor("#94A3B8"));
            detail.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            detail.setMaxLines(2);
            detail.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams detLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            detLp.topMargin = dp(2);
            card.addView(detail, detLp);
        }

        LinearLayout actions = new LinearLayout(context);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams actionsLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        actionsLp.topMargin = dp(8);

        TextView allowBtn = makeApprovalActionButton("İzin Ver", true);
        allowBtn.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) {
                callback.onResolvePermission(perm.requestId, perm.conversationId, true);
            }
        });
        LinearLayout.LayoutParams allowLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        allowLp.rightMargin = dp(6);
        actions.addView(allowBtn, allowLp);

        TextView denyBtn = makeApprovalActionButton("Reddet", false);
        denyBtn.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) {
                callback.onResolvePermission(perm.requestId, perm.conversationId, false);
            }
        });
        actions.addView(denyBtn, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        card.addView(actions, actionsLp);
        return card;
    }

    private TextView makeApprovalActionButton(String label, boolean primary) {
        TextView btn = new TextView(context);
        btn.setText(label);
        btn.setGravity(Gravity.CENTER);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setPadding(dp(10), dp(7), dp(10), dp(7));
        if (primary) {
            btn.setTextColor(Color.parseColor("#0B111D"));
            btn.setBackground(makeRoundedDrawable(Color.parseColor("#F1F5F9"), dp(10), 0, 0));
        } else {
            btn.setTextColor(Color.parseColor("#CBD5E1"));
            btn.setBackground(makeRoundedDrawable(
                    Color.parseColor("#242A36"), dp(10), dp(1), Color.parseColor("#384152")));
        }
        return btn;
    }

    private void renderHostBadgeOnMain() {
        if (hostBadgeView == null) return;
        String host = state.getHostName();
        if (host.isEmpty()) {
            hostBadgeView.setVisibility(View.GONE);
        } else {
            hostBadgeView.setText(host);
            hostBadgeView.setVisibility(View.VISIBLE);
        }
    }

    private void renderStateOnMain() {
        if (overlayRoot == null) return;
        renderHostBadgeOnMain();
        HeySovraOverlayState.Phase phase = state.getPhase();
        boolean active = phase == HeySovraOverlayState.Phase.LISTENING
                || phase == HeySovraOverlayState.Phase.THINKING
                || phase == HeySovraOverlayState.Phase.SPEAKING;

        if (statusTextView != null) {
            statusTextView.setText(state.statusLabel());
            if (phase == HeySovraOverlayState.Phase.ERROR) {
                statusTextView.setTextColor(Color.parseColor("#FCA5A5"));
            } else {
                statusTextView.setTextColor(Color.parseColor(active ? "#7DD3FC" : "#94A3B8"));
            }
        }
        if (statusDot != null) {
            int dotColor = phase == HeySovraOverlayState.Phase.ERROR
                    ? Color.parseColor("#F87171")
                    : (active ? Color.parseColor("#34D399") : Color.parseColor("#64748B"));
            statusDot.setBackground(makeCircleDrawable(dotColor));
        }
        if (accentBar != null) {
            int barColor = phase == HeySovraOverlayState.Phase.LISTENING
                    ? Color.parseColor("#34D399")
                    : (phase == HeySovraOverlayState.Phase.SPEAKING || phase == HeySovraOverlayState.Phase.THINKING
                            ? Color.parseColor("#38BDF8")
                            : Color.parseColor("#475569"));
            accentBar.setBackground(makeRoundedDrawable(barColor, dp(3), 0, 0));
        }
        if (micButton != null) {
            boolean isListening = phase == HeySovraOverlayState.Phase.LISTENING;
            boolean isSpeaking = phase == HeySovraOverlayState.Phase.SPEAKING;
            micButton.setBackground(makeCircleDrawable(
                    Color.parseColor(isListening ? "#10B981" : (isSpeaking ? "#334155" : "#263042"))));
            micButton.setContentDescription(
                    isSpeaking ? "Sözünü kes ve konuş" : (isListening ? "Dinliyorum" : "Mikrofonu başlat"));
        }
        applyAudioLevelPulseOnMain(state.getAudioLevel());

        if (messagesListLayout != null && messagesScrollView != null) {
            messagesListLayout.removeAllViews();
            livePartialTextView = null;
            streamingReplyTextView = null;
            List<HeySovraOverlayState.MessageItem> items = state.snapshotMessages();
            String livePartial = state.getLivePartialTranscript();
            String streamingReply = state.getStreamingReplyText();
            if (items.isEmpty() && livePartial.isEmpty() && streamingReply.isEmpty()) {
                if (phase == HeySovraOverlayState.Phase.THINKING) {
                    emptyHintView.setText("Düşünüyor…");
                } else {
                    emptyHintView.setText("Dinliyorum… konuşabilir ya da aşağıdan yazabilirsin.");
                }
                messagesListLayout.addView(emptyHintView);
            } else {
                for (HeySovraOverlayState.MessageItem item : items) {
                    messagesListLayout.addView(buildMessageRow(item));
                }
                if (!livePartial.isEmpty()) {
                    messagesListLayout.addView(buildLivePartialRow(livePartial));
                }
                if (!streamingReply.isEmpty()) {
                    messagesListLayout.addView(buildStreamingReplyRow(streamingReply));
                }
            }

            updateMessagesScrollHeightOnMain();
        }

        renderApprovalsOnMain();
        renderContextRowOnMain();
        updateSendButtonState();
    }

    private void updateMessagesScrollHeightOnMain() {
        if (messagesScrollView == null) return;
        DisplayMetrics metrics = context.getResources().getDisplayMetrics();
        int maxScrollPx = Math.min(dp(220), Math.round(metrics.heightPixels * 0.34f));
        messagesScrollView.measure(
                View.MeasureSpec.makeMeasureSpec(
                        Math.max(dp(260), metrics.widthPixels - dp(48)),
                        View.MeasureSpec.AT_MOST),
                View.MeasureSpec.makeMeasureSpec(maxScrollPx, View.MeasureSpec.AT_MOST));
        LinearLayout.LayoutParams lp = (LinearLayout.LayoutParams) messagesScrollView.getLayoutParams();
        lp.height = Math.min(messagesScrollView.getMeasuredHeight(), maxScrollPx);
        messagesScrollView.setLayoutParams(lp);
        messagesScrollView.post(() -> messagesScrollView.fullScroll(View.FOCUS_DOWN));
    }

    private View buildLivePartialRow(String text) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setGravity(Gravity.END);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        rowLp.bottomMargin = dp(8);
        row.setLayoutParams(rowLp);

        TextView bubble = new TextView(context);
        bubble.setText(text);
        bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        bubble.setLineSpacing(dp(2), 1.0f);
        bubble.setPadding(dp(12), dp(8), dp(12), dp(8));
        bubble.setMaxWidth(dp(320));
        bubble.setTextColor(Color.parseColor("#E2E8F0"));
        bubble.setBackground(makeRoundedDrawable(
                Color.parseColor("#1D2636"), dp(16), dp(1), Color.parseColor("#6634D399")));
        livePartialTextView = bubble;
        row.addView(bubble);
        return row;
    }

    private View buildStreamingReplyRow(String text) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setGravity(Gravity.START);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        rowLp.bottomMargin = dp(8);
        row.setLayoutParams(rowLp);

        TextView bubble = new TextView(context);
        bubble.setText(text);
        bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        bubble.setLineSpacing(dp(2), 1.0f);
        bubble.setPadding(dp(12), dp(8), dp(12), dp(8));
        bubble.setMaxWidth(dp(320));
        bubble.setTextColor(Color.parseColor("#F1F5F9"));
        bubble.setBackground(makeRoundedDrawable(
                Color.parseColor("#191E2A"), dp(16), dp(1), Color.parseColor("#4D7DD3FC")));
        streamingReplyTextView = bubble;
        row.addView(bubble);
        return row;
    }

    private View buildMessageRow(HeySovraOverlayState.MessageItem item) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.VERTICAL);
        row.setGravity(item.role == HeySovraOverlayState.Role.USER ? Gravity.END : Gravity.START);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        rowLp.bottomMargin = dp(8);
        row.setLayoutParams(rowLp);

        if (!item.text.isEmpty()) {
            TextView bubble = new TextView(context);
            bubble.setText(item.text);
            bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            bubble.setLineSpacing(dp(2), 1.0f);
            bubble.setPadding(dp(12), dp(8), dp(12), dp(8));
            bubble.setMaxWidth(dp(320));
            if (item.role == HeySovraOverlayState.Role.USER) {
                bubble.setTextColor(Color.parseColor("#F8FAFC"));
                bubble.setBackground(makeRoundedDrawable(
                        Color.parseColor("#232C3D"), dp(16), dp(1), Color.parseColor("#2E3B52")));
            } else {
                bubble.setTextColor(Color.parseColor("#E2E8F0"));
                bubble.setBackground(makeRoundedDrawable(
                        Color.parseColor("#191E2A"), dp(16), dp(1), Color.parseColor("#1FFFFFFF")));
            }
            row.addView(bubble);
        }

        if (item.role == HeySovraOverlayState.Role.ASSISTANT && item.hasOpenTarget()) {
            LinearLayout card = new LinearLayout(context);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(dp(12), dp(8), dp(12), dp(8));
            card.setBackground(makeRoundedDrawable(
                    Color.parseColor("#172536"), dp(14), dp(1), Color.parseColor("#4D38BDF8")));
            card.setOnClickListener(v -> {
                dismiss();
                if (callback != null) {
                    callback.onOpenConversation(item.hostId, item.conversationId);
                }
            });

            if (!item.taskTitle.isEmpty()) {
                TextView taskTitleView = new TextView(context);
                taskTitleView.setText(item.taskTitle);
                taskTitleView.setTextColor(Color.parseColor("#F8FAFC"));
                taskTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                taskTitleView.setTypeface(Typeface.DEFAULT_BOLD);
                taskTitleView.setMaxLines(2);
                taskTitleView.setEllipsize(TextUtils.TruncateAt.END);
                card.addView(taskTitleView);
            }

            TextView ctaText = new TextView(context);
            String label = !item.projectName.isEmpty()
                    ? "Sovra'da Aç · " + item.projectName
                    : "Sovra'da Aç";
            ctaText.setText(label);
            ctaText.setTextColor(Color.parseColor("#BAE6FD"));
            ctaText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            ctaText.setMaxLines(1);
            ctaText.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams ctaLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT);
            if (!item.taskTitle.isEmpty()) {
                ctaLp.topMargin = dp(3);
            }
            card.addView(ctaText, ctaLp);

            LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT);
            cardLp.topMargin = dp(6);
            row.addView(card, cardLp);
        }

        return row;
    }

    private static GradientDrawable makeRoundedDrawable(int fillColor, float radiusPx, int strokePx, int strokeColor) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fillColor);
        d.setCornerRadius(radiusPx);
        if (strokePx > 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    private static GradientDrawable makeCircleDrawable(int fillColor) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(fillColor);
        return d;
    }

    private int dp(float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
