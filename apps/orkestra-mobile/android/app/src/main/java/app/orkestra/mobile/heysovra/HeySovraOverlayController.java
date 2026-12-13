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
import android.view.animation.OvershootInterpolator;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android sistem geneli (diğer uygulamaların üstünde) Siri / Apple Intelligence tarzı
 * ışıltılı cam "Hey Sovra" kayan paneli (`TYPE_APPLICATION_OVERLAY`).
 * - Aşama 1 (Kompakt Siri Kapsülü): Yeni uyanmada ince, yüzen, 30dp oval buzlu cam kapsül,
 *   canlı ses dalgalı Sovra küresi, canlı akan sözler, klavye ve kapat düğmesi.
 * - Aşama 2 (Akıcı Genişleme): Mesaj, canlı yanıt akışı, görev kartı, onay/izin veya klavye
 *   dokunuşunda yumuşak animasyonla ferah cam karta genişler; üst tutamaçtan aşağı kaydırarak
 *   kapatma (swipe-down dismiss) destekler.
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
    private HeySovraAuraView auraCard;
    private LinearLayout contentStack;

    // Aşama 1: Kompakt Siri Kapsülü
    private LinearLayout compactCapsuleRow;
    private HeySovraAuraView.SovraWaveOrbView capsuleOrbView;
    private TextView capsulePrimaryTextView;
    private TextView capsuleHostTagView;
    private FrameLayout capsuleKeyboardBtn;
    private FrameLayout capsuleCloseBtn;

    // Aşama 2: Genişletilmiş Cam Kart
    private LinearLayout expandedContainer;
    private LinearLayout dragHandleZone;
    private HeySovraAuraView.SovraWaveOrbView headerOrbView;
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
    private EditText inputEditText;
    private View micPulseRing;
    private FrameLayout micButton;
    private HeySovraAuraView.SovraVectorIconView micIconView;
    private FrameLayout sendButton;
    private HeySovraAuraView.SovraVectorIconView sendIconView;

    private volatile long lastAudioLevelEmitMs = 0L;
    private volatile float lastEmittedAudioLevel = 0f;

    private WindowManager.LayoutParams activeLayoutParams;
    private boolean windowFocusable = false;
    private boolean attached = false;
    private boolean dismissing = false;
    private boolean expandedByUser = false;
    private boolean currentlyCompact = true;
    /** Mini pencerede sesli kullanımda görünen mesaj sayısı (son soru + cevap). */
    private static final int MINI_VISIBLE_MESSAGES = 2;
    private int bottomInsetPx = 0;
    private HeySovraEdgeGlowView edgeGlow;
    private float swipeStartRawY = 0f;
    private float swipeDeltaY = 0f;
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
            if (resetConversation) {
                expandedByUser = false;
                hideKeyboardAndClearFocusOnMain(true);
            }
            ensureAttachedAndAnimateIn();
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

    /** Kayıt sırasında normalize edilmiş ses düzeyini (0..1) aura çerçevesi ve küreye yansıtır. */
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
        if (auraCard != null) {
            auraCard.setAudioLevel(level);
        }
        if (edgeGlow != null) {
            edgeGlow.setLevel(level);
        }
        if (capsuleOrbView != null) {
            capsuleOrbView.setAudioLevel(level);
        }
        if (headerOrbView != null) {
            headerOrbView.setAudioLevel(level);
        }
        if (micPulseRing == null) return;
        boolean listening = state.getPhase() == HeySovraOverlayState.Phase.LISTENING;
        if (!listening || level <= 0.01f) {
            micPulseRing.setScaleX(1f);
            micPulseRing.setScaleY(1f);
            micPulseRing.setAlpha(listening ? 0.24f : 0f);
            return;
        }
        float scale = 1.0f + level * 0.38f;
        float alpha = 0.26f + level * 0.48f;
        micPulseRing.setScaleX(scale);
        micPulseRing.setScaleY(scale);
        micPulseRing.setAlpha(Math.min(0.75f, alpha));
    }

    public void appendUserMessage(String text) {
        state.appendUserMessage(text);
        mainHandler.post(() -> {
            if (attached) {
                renderStateOnMain();
            }
        });
    }

    /** Canlı ses ara metnini kompakt kapsülde veya genişlemiş sohbette anlık gösterir. */
    public void setLivePartialTranscript(String partial) {
        state.setLivePartialTranscript(partial);
        mainHandler.post(() -> {
            if (!attached) return;
            String current = state.getLivePartialTranscript();
            if (currentlyCompact) {
                renderCapsuleTextOnMain();
                return;
            }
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
            if (currentlyCompact) {
                renderStateOnMain();
                return;
            }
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
                if (auraCard != null) {
                    auraCard.setAlpha(0f);
                    auraCard.setScaleX(0.96f);
                    auraCard.setScaleY(0.96f);
                    auraCard.setTranslationY(dp(120));
                    auraCard.animate()
                            .alpha(1f)
                            .scaleX(1f)
                            .scaleY(1f)
                            .translationY(0f)
                            .setDuration(420L)
                            .setInterpolator(new OvershootInterpolator(0.9f))
                            .start();
                }
                showEdgeGlowOnMain();
            } catch (Throwable error) {
                attached = false;
                Log.w(TAG, "addView failed: " + error.getClass().getSimpleName() + ": " + error.getMessage());
            }
        } else if (auraCard != null) {
            auraCard.animate().cancel();
            auraCard.setAlpha(1f);
            auraCard.setScaleX(1f);
            auraCard.setScaleY(1f);
            auraCard.setTranslationY(0f);
            showEdgeGlowOnMain();
        }
    }

    /** Kart yanlardan ve alttan biraz içeride; parıltı ise ekranın kenarlarına kadar uzanır. */
    private void applyEdgePaddingOnMain() {
        if (overlayRoot == null) return;
        int side = dp(10);
        int bottomGap = bottomInsetPx + dp(10);
        overlayRoot.setPadding(side, dp(8), side, bottomGap);
        if (edgeGlow != null && edgeGlow.getLayoutParams() instanceof FrameLayout.LayoutParams) {
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) edgeGlow.getLayoutParams();
            lp.leftMargin = -side;
            lp.rightMargin = -side;
            lp.bottomMargin = -bottomGap;
            edgeGlow.setLayoutParams(lp);
        }
    }

    private void showEdgeGlowOnMain() {
        if (edgeGlow == null) return;
        edgeGlow.animate().cancel();
        edgeGlow.setTranslationY(dp(60));
        edgeGlow.animate()
                .translationY(0f)
                .setDuration(380L)
                .setInterpolator(new DecelerateInterpolator(1.6f))
                .start();
        edgeGlow.start();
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
        if (edgeGlow != null) {
            edgeGlow.animate().cancel();
            edgeGlow.animate().alpha(0f).translationY(dp(60)).setDuration(220L).start();
        }
        if (auraCard != null) {
            auraCard.animate().cancel();
            auraCard.animate()
                    .alpha(0f)
                    .scaleX(0.97f)
                    .scaleY(0.97f)
                    .translationY(dp(140))
                    .setDuration(240L)
                    .setInterpolator(new AccelerateInterpolator(1.4f))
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
        if (edgeGlow != null) {
            edgeGlow.animate().cancel();
            edgeGlow.stop();
        }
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
        expandedByUser = false;
        currentlyCompact = true;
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
        activeLayoutParams.width = WindowManager.LayoutParams.MATCH_PARENT;
        applyEdgePaddingOnMain();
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

        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                flags,
                PixelFormat.TRANSLUCENT);
        // Gemini/Siri tarzı: ekranın altından kayarak gelir.
        params.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        params.x = 0;
        params.y = 0;
        params.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                | WindowManager.LayoutParams.SOFT_INPUT_STATE_HIDDEN;
        return params;
    }

    private void buildViews() {
        overlayRoot = new OverlayRootLayout(context);
        overlayRoot.setClipChildren(false);
        overlayRoot.setClipToPadding(false);
        overlayRoot.setFocusableInTouchMode(true);
        // Gemini/Siri tarzı: kart ekranın altında, gezinme çubuğu ve klavyenin hemen üstünde durur.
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
            applyEdgePaddingOnMain();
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

        // Ekranın alt kenarından yükselen renkli parıltı (kartın arkasında).
        edgeGlow = new HeySovraEdgeGlowView(context);
        overlayRoot.addView(edgeGlow, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, dp(170), Gravity.BOTTOM));

        auraCard = new HeySovraAuraView(context);
        auraCard.setElevation(dp(18));
        auraCard.setPadding(dp(4), dp(4), dp(4), dp(4));
        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM);
        overlayRoot.addView(auraCard, cardLp);
        applyEdgePaddingOnMain();

        contentStack = new LinearLayout(context);
        contentStack.setOrientation(LinearLayout.VERTICAL);
        contentStack.setClipChildren(false);
        contentStack.setClipToPadding(false);
        auraCard.addView(contentStack, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT));

        buildCompactCapsuleViews();
        buildExpandedCardViews();
    }

    /** Aşama 1: İnce, zarif, yüzen Siri cam kapsülü. */
    private void buildCompactCapsuleViews() {
        compactCapsuleRow = new LinearLayout(context);
        compactCapsuleRow.setOrientation(LinearLayout.HORIZONTAL);
        compactCapsuleRow.setGravity(Gravity.CENTER_VERTICAL);
        compactCapsuleRow.setPadding(dp(10), dp(9), dp(10), dp(9));
        compactCapsuleRow.setMinimumHeight(dp(58));
        attachSwipeDownDismiss(compactCapsuleRow);

        capsuleOrbView = new HeySovraAuraView.SovraWaveOrbView(context);
        capsuleOrbView.setContentDescription("Mikrofonu başlat veya bitir");
        capsuleOrbView.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) callback.onMicPressed();
        });
        LinearLayout.LayoutParams orbLp = new LinearLayout.LayoutParams(dp(40), dp(40));
        orbLp.rightMargin = dp(10);
        compactCapsuleRow.addView(capsuleOrbView, orbLp);

        LinearLayout textCol = new LinearLayout(context);
        textCol.setOrientation(LinearLayout.VERTICAL);
        textCol.setGravity(Gravity.CENTER_VERTICAL);
        textCol.setOnClickListener(v -> expandToCardOnMain(false));

        capsulePrimaryTextView = new TextView(context);
        capsulePrimaryTextView.setText("Dinliyorum…");
        capsulePrimaryTextView.setTextColor(Color.parseColor("#F8FAFC"));
        capsulePrimaryTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        capsulePrimaryTextView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        capsulePrimaryTextView.setMaxLines(2);
        capsulePrimaryTextView.setEllipsize(TextUtils.TruncateAt.END);
        textCol.addView(capsulePrimaryTextView);

        capsuleHostTagView = new TextView(context);
        capsuleHostTagView.setTextColor(Color.parseColor("#94A3B8"));
        capsuleHostTagView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        capsuleHostTagView.setMaxLines(1);
        capsuleHostTagView.setEllipsize(TextUtils.TruncateAt.END);
        capsuleHostTagView.setVisibility(View.GONE);
        LinearLayout.LayoutParams hostTagLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        hostTagLp.topMargin = dp(1);
        textCol.addView(capsuleHostTagView, hostTagLp);

        LinearLayout.LayoutParams textColLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        textColLp.rightMargin = dp(8);
        compactCapsuleRow.addView(textCol, textColLp);

        capsuleKeyboardBtn = makeGlassIconButton(
                HeySovraAuraView.SovraVectorIconView.IconKind.KEYBOARD,
                Color.parseColor("#E2E8F0"),
                Color.parseColor("#18FFFFFF"),
                dp(34),
                "Yazarak sor");
        capsuleKeyboardBtn.setOnClickListener(v -> expandToCardOnMain(true));
        LinearLayout.LayoutParams kbLp = new LinearLayout.LayoutParams(dp(34), dp(34));
        kbLp.rightMargin = dp(6);
        compactCapsuleRow.addView(capsuleKeyboardBtn, kbLp);

        capsuleCloseBtn = makeGlassIconButton(
                HeySovraAuraView.SovraVectorIconView.IconKind.CLOSE,
                Color.parseColor("#CBD5E1"),
                Color.parseColor("#14FFFFFF"),
                dp(32),
                "Kapat");
        capsuleCloseBtn.setOnClickListener(v -> dismissAnimatedInternal(true));
        compactCapsuleRow.addView(capsuleCloseBtn, new LinearLayout.LayoutParams(dp(32), dp(32)));

        contentStack.addView(compactCapsuleRow, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
    }

    /** Aşama 2: Genişletilmiş ferah Siri cam kartı. */
    private void buildExpandedCardViews() {
        expandedContainer = new LinearLayout(context);
        expandedContainer.setOrientation(LinearLayout.VERTICAL);
        expandedContainer.setPadding(dp(14), dp(8), dp(14), dp(12));
        expandedContainer.setVisibility(View.GONE);
        expandedContainer.setClipChildren(false);
        expandedContainer.setClipToPadding(false);

        // Tutamaç + aşağı kaydırarak kapatma bölgesi
        dragHandleZone = new LinearLayout(context);
        dragHandleZone.setOrientation(LinearLayout.VERTICAL);
        dragHandleZone.setGravity(Gravity.CENTER_HORIZONTAL);
        dragHandleZone.setPadding(0, dp(2), 0, dp(8));
        attachSwipeDownDismiss(dragHandleZone);

        View handlePill = new View(context);
        handlePill.setBackground(makeRoundedDrawable(Color.parseColor("#40FFFFFF"), dp(3), 0, 0));
        dragHandleZone.addView(handlePill, new LinearLayout.LayoutParams(dp(38), dp(4)));

        // Başlık satırı
        LinearLayout header = new LinearLayout(context);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams headerLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        headerLp.topMargin = dp(8);

        headerOrbView = new HeySovraAuraView.SovraWaveOrbView(context);
        LinearLayout.LayoutParams hOrbLp = new LinearLayout.LayoutParams(dp(30), dp(30));
        hOrbLp.rightMargin = dp(9);
        header.addView(headerOrbView, hOrbLp);

        LinearLayout titleCol = new LinearLayout(context);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams titleColLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);

        LinearLayout titleRow = new LinearLayout(context);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);

        TextView titleView = new TextView(context);
        titleView.setText("Hey Sovra");
        titleView.setTextColor(Color.parseColor("#F8FAFC"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        titleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        titleRow.addView(titleView);

        hostBadgeView = new TextView(context);
        hostBadgeView.setTextColor(Color.parseColor("#BAE6FD"));
        hostBadgeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        hostBadgeView.setTypeface(Typeface.DEFAULT_BOLD);
        hostBadgeView.setPadding(dp(8), dp(2), dp(8), dp(2));
        hostBadgeView.setMaxLines(1);
        hostBadgeView.setMaxWidth(dp(96));
        hostBadgeView.setEllipsize(TextUtils.TruncateAt.END);
        hostBadgeView.setBackground(makeRoundedDrawable(
                Color.parseColor("#1D2D44"), dp(10), dp(1), Color.parseColor("#4438BDF8")));
        hostBadgeView.setVisibility(View.GONE);
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        badgeLp.leftMargin = dp(7);
        titleRow.addView(hostBadgeView, badgeLp);
        titleCol.addView(titleRow);

        statusTextView = new TextView(context);
        statusTextView.setText("Dinliyorum…");
        statusTextView.setTextColor(Color.parseColor("#7DD3FC"));
        statusTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        titleCol.addView(statusTextView);

        header.addView(titleCol, titleColLp);

        FrameLayout closeBtn = makeGlassIconButton(
                HeySovraAuraView.SovraVectorIconView.IconKind.CLOSE,
                Color.parseColor("#CBD5E1"),
                Color.parseColor("#18FFFFFF"),
                dp(32),
                "Kapat");
        closeBtn.setOnClickListener(v -> dismissAnimatedInternal(true));
        header.addView(closeBtn, new LinearLayout.LayoutParams(dp(32), dp(32)));

        dragHandleZone.addView(header, headerLp);
        expandedContainer.addView(dragHandleZone, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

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
        expandedContainer.addView(messagesScrollView, scrollLp);

        emptyHintView = new TextView(context);
        emptyHintView.setText("Dinliyorum… konuşabilir ya da aşağıdan yazabilirsin.");
        emptyHintView.setTextColor(Color.parseColor("#94A3B8"));
        emptyHintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        emptyHintView.setGravity(Gravity.CENTER);
        emptyHintView.setPadding(dp(8), dp(12), dp(8), dp(12));

        // Bekleyen güvenlik onayı & ajan izin kartları
        approvalsContainer = new LinearLayout(context);
        approvalsContainer.setOrientation(LinearLayout.VERTICAL);
        approvalsContainer.setVisibility(View.GONE);
        LinearLayout.LayoutParams approvalsLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        approvalsLp.bottomMargin = dp(8);
        expandedContainer.addView(approvalsContainer, approvalsLp);

        // Bağlam ekleme çubuğu (modern vektör simgeli Ekran + Pano hapları)
        contextRowLayout = new LinearLayout(context);
        contextRowLayout.setOrientation(LinearLayout.HORIZONTAL);
        contextRowLayout.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams contextRowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        contextRowLp.bottomMargin = dp(8);

        LinearLayout screenCaptureBtn = makeContextPillButton(
                HeySovraAuraView.SovraVectorIconView.IconKind.SCREEN, "Ekran", "Ekran görüntüsü ekle");
        screenCaptureBtn.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            hideKeyboardAndClearFocusOnMain(false);
            if (callback != null) callback.onCaptureScreenRequested();
        });
        LinearLayout.LayoutParams screenBtnLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        screenBtnLp.rightMargin = dp(6);
        contextRowLayout.addView(screenCaptureBtn, screenBtnLp);

        LinearLayout clipboardBtn = makeContextPillButton(
                HeySovraAuraView.SovraVectorIconView.IconKind.CLIPBOARD, "Pano", "Panodaki metni ekle");
        clipboardBtn.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) callback.onReadClipboardRequested();
        });
        LinearLayout.LayoutParams clipBtnLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        clipBtnLp.rightMargin = dp(8);
        contextRowLayout.addView(clipboardBtn, clipBtnLp);

        attachmentChipsLayout = new LinearLayout(context);
        attachmentChipsLayout.setOrientation(LinearLayout.HORIZONTAL);
        attachmentChipsLayout.setGravity(Gravity.CENTER_VERTICAL);
        contextRowLayout.addView(attachmentChipsLayout, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        expandedContainer.addView(contextRowLayout, contextRowLp);

        // Alt yüzen cam hap giriş çubuğu
        LinearLayout composer = new LinearLayout(context);
        composer.setOrientation(LinearLayout.HORIZONTAL);
        composer.setGravity(Gravity.CENTER_VERTICAL);
        composer.setPadding(dp(14), dp(5), dp(6), dp(5));
        composer.setBackground(makeRoundedDrawable(
                Color.parseColor("#18FFFFFF"),
                dp(24),
                dp(1),
                Color.parseColor("#2AFFFFFF")));
        composer.setClipChildren(false);
        composer.setClipToPadding(false);

        inputEditText = new EditText(context);
        inputEditText.setHint("Sovra'ya yaz veya konuş…");
        inputEditText.setHintTextColor(Color.parseColor("#8A99B0"));
        inputEditText.setTextColor(Color.parseColor("#F8FAFC"));
        inputEditText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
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
        composer.addView(inputEditText, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        // Modern vektör mikrofon düğmesi + canlı nabız halkası
        FrameLayout micSlot = new FrameLayout(context);
        micSlot.setClipChildren(false);
        micSlot.setClipToPadding(false);

        micPulseRing = new View(context);
        GradientDrawable pulseDrawable = new GradientDrawable();
        pulseDrawable.setShape(GradientDrawable.OVAL);
        pulseDrawable.setColor(Color.parseColor("#2438BDF8"));
        pulseDrawable.setStroke(dp(1.5f), Color.parseColor("#9934D399"));
        micPulseRing.setBackground(pulseDrawable);
        micPulseRing.setAlpha(0f);
        FrameLayout.LayoutParams ringLp = new FrameLayout.LayoutParams(dp(36), dp(36));
        ringLp.gravity = Gravity.CENTER;
        micSlot.addView(micPulseRing, ringLp);

        micButton = new FrameLayout(context);
        micButton.setBackground(makeCircleDrawable(Color.parseColor("#243045")));
        micButton.setContentDescription("Mikrofonu başlat");
        micIconView = new HeySovraAuraView.SovraVectorIconView(
                context, HeySovraAuraView.SovraVectorIconView.IconKind.MIC);
        micIconView.setIconColor(Color.WHITE);
        FrameLayout.LayoutParams micIconLp = new FrameLayout.LayoutParams(dp(19), dp(19));
        micIconLp.gravity = Gravity.CENTER;
        micButton.addView(micIconView, micIconLp);
        micButton.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            hideKeyboardAndClearFocusOnMain(false);
            if (callback != null) callback.onMicPressed();
        });
        FrameLayout.LayoutParams micInnerLp = new FrameLayout.LayoutParams(dp(36), dp(36));
        micInnerLp.gravity = Gravity.CENTER;
        micSlot.addView(micButton, micInnerLp);

        LinearLayout.LayoutParams micLp = new LinearLayout.LayoutParams(dp(42), dp(42));
        micLp.rightMargin = dp(4);
        composer.addView(micSlot, micLp);

        // Modern vektör gönder düğmesi (yukarı ok)
        sendButton = new FrameLayout(context);
        sendButton.setBackground(makeCircleDrawable(Color.parseColor("#38BDF8")));
        sendButton.setContentDescription("Gönder");
        sendIconView = new HeySovraAuraView.SovraVectorIconView(
                context, HeySovraAuraView.SovraVectorIconView.IconKind.SEND);
        sendIconView.setIconColor(Color.parseColor("#08101C"));
        FrameLayout.LayoutParams sendIconLp = new FrameLayout.LayoutParams(dp(18), dp(18));
        sendIconLp.gravity = Gravity.CENTER;
        sendButton.addView(sendIconView, sendIconLp);
        sendButton.setOnClickListener(v -> submitTypedMessage());
        composer.addView(sendButton, new LinearLayout.LayoutParams(dp(36), dp(36)));

        expandedContainer.addView(composer, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        contentStack.addView(expandedContainer, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));
    }

    /** Tutamaçtan veya kapsülden aşağı kaydırarak kapatma (swipe-down dismiss). */
    private void attachSwipeDownDismiss(View target) {
        target.setOnTouchListener((v, event) -> {
            if (auraCard == null) return false;
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    swipeStartRawY = event.getRawY();
                    swipeDeltaY = 0f;
                    return false;
                case MotionEvent.ACTION_MOVE:
                    float dy = event.getRawY() - swipeStartRawY;
                    if (dy > dp(6)) {
                        swipeDeltaY = dy;
                        auraCard.setTranslationY(dy);
                        float fade = Math.max(0.35f, 1f - (dy / dp(180)));
                        auraCard.setAlpha(fade);
                        return true;
                    }
                    return false;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    if (swipeDeltaY > dp(48)) {
                        swipeDeltaY = 0f;
                        dismissAnimatedInternal(true);
                        return true;
                    }
                    if (swipeDeltaY > 0f) {
                        swipeDeltaY = 0f;
                        auraCard.animate()
                                .translationY(0f)
                                .alpha(1f)
                                .setDuration(220L)
                                .setInterpolator(new OvershootInterpolator(1.2f))
                                .start();
                        return true;
                    }
                    return false;
                default:
                    return false;
            }
        });
    }

    private void expandToCardOnMain(boolean focusKeyboard) {
        cancelScheduledAutoDismiss();
        expandedByUser = true;
        renderStateOnMain();
        if (focusKeyboard && inputEditText != null) {
            setWindowFocusableOnMain(true);
            userComposingText.set(true);
            inputEditText.requestFocus();
            if (inputMethodManager != null) {
                inputEditText.post(() -> {
                    try {
                        inputMethodManager.showSoftInput(inputEditText, InputMethodManager.SHOW_IMPLICIT);
                    } catch (Throwable ignored) {
                    }
                });
            }
        }
    }

    private FrameLayout makeGlassIconButton(
            HeySovraAuraView.SovraVectorIconView.IconKind kind,
            int iconColor,
            int bgColor,
            int sizePx,
            String contentDescription) {
        FrameLayout btn = new FrameLayout(context);
        btn.setBackground(makeCircleDrawable(bgColor));
        btn.setContentDescription(contentDescription);
        HeySovraAuraView.SovraVectorIconView icon = new HeySovraAuraView.SovraVectorIconView(context, kind);
        icon.setIconColor(iconColor);
        int iconSize = Math.round(sizePx * 0.54f);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(iconSize, iconSize);
        lp.gravity = Gravity.CENTER;
        btn.addView(icon, lp);
        return btn;
    }

    private LinearLayout makeContextPillButton(
            HeySovraAuraView.SovraVectorIconView.IconKind iconKind,
            String label,
            String contentDescription) {
        LinearLayout pill = new LinearLayout(context);
        pill.setOrientation(LinearLayout.HORIZONTAL);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        pill.setPadding(dp(10), dp(5), dp(11), dp(5));
        pill.setContentDescription(contentDescription);
        pill.setBackground(makeRoundedDrawable(
                Color.parseColor("#16FFFFFF"), dp(14), dp(1), Color.parseColor("#26FFFFFF")));

        HeySovraAuraView.SovraVectorIconView icon =
                new HeySovraAuraView.SovraVectorIconView(context, iconKind);
        icon.setIconColor(Color.parseColor("#BAE6FD"));
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(14), dp(14));
        iconLp.rightMargin = dp(5);
        pill.addView(icon, iconLp);

        TextView text = new TextView(context);
        text.setText(label);
        text.setTextColor(Color.parseColor("#E2E8F0"));
        text.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        text.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        pill.addView(text);
        return pill;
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
        sendButton.setAlpha(enabled ? 1f : 0.34f);
    }

    private void renderContextRowOnMain() {
        if (contextRowLayout != null) {
            // Sesli kullanımda "Ekran / Pano" düğmeleri gizli; yazarken ya da ek varken görünür.
            boolean showContext = windowFocusable || !state.snapshotAttachments().isEmpty();
            contextRowLayout.setVisibility(showContext ? View.VISIBLE : View.GONE);
        }
        if (attachmentChipsLayout == null) return;
        attachmentChipsLayout.removeAllViews();
        List<HeySovraContextCapture.Attachment> items = state.snapshotAttachments();
        for (HeySovraContextCapture.Attachment item : items) {
            String chipLabel;
            if (HeySovraContextCapture.KIND_SCREENSHOT.equals(item.kind)) {
                chipLabel = "Ekran eklendi ×";
            } else if (HeySovraContextCapture.KIND_CLIPBOARD.equals(item.kind)) {
                chipLabel = "Pano eklendi ×";
            } else {
                chipLabel = "Görsel eklendi ×";
            }
            TextView chip = new TextView(context);
            chip.setText(chipLabel);
            chip.setTextColor(Color.parseColor("#F8FAFC"));
            chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
            chip.setTypeface(Typeface.DEFAULT_BOLD);
            chip.setMaxLines(1);
            chip.setEllipsize(TextUtils.TruncateAt.END);
            chip.setPadding(dp(10), dp(4), dp(10), dp(4));
            chip.setBackground(makeRoundedDrawable(
                    Color.parseColor("#2B3B55"), dp(14), dp(1), Color.parseColor("#5538BDF8")));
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
                Color.parseColor("#18FFFFFF"), dp(16), dp(1), Color.parseColor("#3338BDF8")));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(6);
        card.setLayoutParams(cardLp);

        TextView badge = new TextView(context);
        badge.setText("GÜVENLİK ONAYI");
        badge.setTextColor(Color.parseColor("#7DD3FC"));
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
                Color.parseColor("#18FFFFFF"), dp(16), dp(1), Color.parseColor("#3338BDF8")));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(6);
        card.setLayoutParams(cardLp);

        TextView badge = new TextView(context);
        String header = perm.projectName.isEmpty() ? "AJAN İZİN İSTEĞİ" : perm.projectName.toUpperCase() + " · İZİN";
        badge.setText(header);
        badge.setTextColor(Color.parseColor("#7DD3FC"));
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
        btn.setPadding(dp(10), dp(8), dp(10), dp(8));
        if (primary) {
            btn.setTextColor(Color.parseColor("#08101C"));
            btn.setBackground(makeRoundedDrawable(Color.parseColor("#F1F5F9"), dp(12), 0, 0));
        } else {
            btn.setTextColor(Color.parseColor("#CBD5E1"));
            btn.setBackground(makeRoundedDrawable(
                    Color.parseColor("#22FFFFFF"), dp(12), dp(1), Color.parseColor("#33FFFFFF")));
        }
        return btn;
    }

    /** "SELIM-MacBook-Air" gibi uzun cihaz adlarını kısa ve okunur bir etikete çevirir. */
    static String shortHostLabel(String host) {
        String raw = host == null ? "" : host.trim();
        if (raw.isEmpty()) return "";
        String lower = raw.toLowerCase(java.util.Locale.ROOT);
        if (lower.contains("macbook") || lower.contains("imac") || lower.contains("mac mini")
                || lower.endsWith("-mac") || lower.equals("mac")) {
            return "Mac";
        }
        if (lower.contains("huawei")) return "Huawei";
        String first = raw.split("[-_.\\s]+")[0];
        if (first.isEmpty()) first = raw;
        return first.length() > 14 ? first.substring(0, 13) + "\u2026" : first;
    }

    private void renderHostBadgeOnMain() {
        String host = state.getHostName();
        if (hostBadgeView != null) {
            if (host.isEmpty()) {
                hostBadgeView.setVisibility(View.GONE);
            } else {
                hostBadgeView.setText(shortHostLabel(host));
                hostBadgeView.setVisibility(View.VISIBLE);
            }
        }
        if (capsuleHostTagView != null) {
            if (host.isEmpty()) {
                capsuleHostTagView.setVisibility(View.GONE);
            } else {
                capsuleHostTagView.setText("Hey Sovra · " + shortHostLabel(host));
                capsuleHostTagView.setVisibility(View.VISIBLE);
            }
        }
    }

    private void renderCapsuleTextOnMain() {
        if (capsulePrimaryTextView == null) return;
        String livePartial = state.getLivePartialTranscript();
        if (!livePartial.isEmpty()) {
            capsulePrimaryTextView.setText(livePartial);
            capsulePrimaryTextView.setTextColor(Color.parseColor("#F8FAFC"));
        } else {
            HeySovraOverlayState.Phase phase = state.getPhase();
            capsulePrimaryTextView.setText(state.statusLabel());
            capsulePrimaryTextView.setTextColor(phase == HeySovraOverlayState.Phase.ERROR
                    ? Color.parseColor("#FCA5A5")
                    : Color.parseColor("#E0F2FE"));
        }
    }

    private void renderStateOnMain() {
        if (overlayRoot == null) return;
        renderHostBadgeOnMain();
        HeySovraOverlayState.Phase phase = state.getPhase();
        boolean active = phase == HeySovraOverlayState.Phase.LISTENING
                || phase == HeySovraOverlayState.Phase.THINKING
                || phase == HeySovraOverlayState.Phase.SPEAKING;

        if (auraCard != null) {
            auraCard.setPhase(phase);
        }
        if (capsuleOrbView != null) {
            capsuleOrbView.setPhase(phase);
        }
        if (headerOrbView != null) {
            headerOrbView.setPhase(phase);
        }

        boolean nextCompact = state.isCompactCapsulePreferred(expandedByUser || userComposingText.get());
        if (nextCompact != currentlyCompact) {
            currentlyCompact = nextCompact;
            if (attached && contentStack != null) {
                // Otomatik geçiş bir an boş kutu gösteriyordu: anında değiştir, içeriği yumuşakça belirt.
                View incoming = nextCompact ? compactCapsuleRow : expandedContainer;
                if (incoming != null) {
                    incoming.animate().cancel();
                    incoming.setAlpha(0f);
                    incoming.animate().alpha(1f).setDuration(180L).start();
                }
            }
        }

        if (auraCard != null) {
            auraCard.setCornerRadiusDp(currentlyCompact ? 32f : 32f);
        }
        if (compactCapsuleRow != null) {
            compactCapsuleRow.setVisibility(currentlyCompact ? View.VISIBLE : View.GONE);
        }
        if (expandedContainer != null) {
            expandedContainer.setVisibility(currentlyCompact ? View.GONE : View.VISIBLE);
        }

        if (currentlyCompact) {
            renderCapsuleTextOnMain();
            applyAudioLevelPulseOnMain(state.getAudioLevel());
            return;
        }

        if (statusTextView != null) {
            statusTextView.setText(state.statusLabel());
            if (phase == HeySovraOverlayState.Phase.ERROR) {
                statusTextView.setTextColor(Color.parseColor("#FCA5A5"));
            } else {
                statusTextView.setTextColor(Color.parseColor(active ? "#7DD3FC" : "#94A3B8"));
            }
        }
        if (micButton != null && micIconView != null) {
            boolean isListening = phase == HeySovraOverlayState.Phase.LISTENING;
            boolean isSpeaking = phase == HeySovraOverlayState.Phase.SPEAKING;
            if (isListening) {
                micButton.setBackground(makeCircleDrawable(Color.parseColor("#10B981")));
                micIconView.setIconKind(HeySovraAuraView.SovraVectorIconView.IconKind.STOP);
                micIconView.setIconColor(Color.parseColor("#04120E"));
                micButton.setContentDescription("Dinlemeyi bitir ve gönder");
            } else if (isSpeaking) {
                micButton.setBackground(makeCircleDrawable(Color.parseColor("#334155")));
                micIconView.setIconKind(HeySovraAuraView.SovraVectorIconView.IconKind.MIC);
                micIconView.setIconColor(Color.WHITE);
                micButton.setContentDescription("Sözünü kes ve konuş");
            } else {
                micButton.setBackground(makeCircleDrawable(Color.parseColor("#243045")));
                micIconView.setIconKind(HeySovraAuraView.SovraVectorIconView.IconKind.MIC);
                micIconView.setIconColor(Color.parseColor("#E0F2FE"));
                micButton.setContentDescription("Mikrofonu başlat");
            }
        }
        applyAudioLevelPulseOnMain(state.getAudioLevel());

        if (messagesListLayout != null && messagesScrollView != null) {
            messagesListLayout.removeAllViews();
            livePartialTextView = null;
            streamingReplyTextView = null;
            List<HeySovraOverlayState.MessageItem> items = state.snapshotMessages();
            if (!windowFocusable && items.size() > MINI_VISIBLE_MESSAGES) {
                // Sesli kullanımda mini pencere yalnız son soru-cevabı gösterir.
                items = items.subList(items.size() - MINI_VISIBLE_MESSAGES, items.size());
            }
            String livePartial = state.getLivePartialTranscript();
            String streamingReply = state.getStreamingReplyText();
            if (items.isEmpty() && livePartial.isEmpty() && streamingReply.isEmpty()) {
                if (phase == HeySovraOverlayState.Phase.THINKING) {
                    emptyHintView.setText("Düşünüyor…");
                } else if (phase == HeySovraOverlayState.Phase.ERROR && !state.getErrorMessage().isEmpty()) {
                    emptyHintView.setText(state.getErrorMessage());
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
        int maxScrollPx = Math.min(dp(190), Math.round(metrics.heightPixels * 0.28f));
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
        bubble.setPadding(dp(13), dp(9), dp(13), dp(9));
        bubble.setMaxWidth(dp(320));
        bubble.setTextColor(Color.parseColor("#E0F2FE"));
        bubble.setBackground(makeRoundedDrawable(
                Color.parseColor("#2422D3EE"), dp(18), dp(1), Color.parseColor("#7734D399")));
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
        bubble.setPadding(dp(13), dp(9), dp(13), dp(9));
        bubble.setMaxWidth(dp(320));
        bubble.setTextColor(Color.parseColor("#F1F5F9"));
        bubble.setBackground(makeRoundedDrawable(
                Color.parseColor("#18FFFFFF"), dp(18), dp(1), Color.parseColor("#5538BDF8")));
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
            bubble.setPadding(dp(13), dp(9), dp(13), dp(9));
            bubble.setMaxWidth(Math.round(context.getResources().getDisplayMetrics().widthPixels * 0.72f));
            if (item.role == HeySovraOverlayState.Role.USER) {
                bubble.setTextColor(Color.parseColor("#F8FAFC"));
                bubble.setBackground(makeRoundedDrawable(
                        Color.parseColor("#FF2A3F6E"), dp(18), 0, 0));
            } else {
                bubble.setTextColor(Color.parseColor("#E2E8F0"));
                bubble.setBackground(makeRoundedDrawable(
                        Color.parseColor("#FF1A2030"), dp(18), 0, 0));
            }
            // Baloncuk yazı kadar genişler (önce tüm satırı kaplıyordu); kullanıcı sağda, Sovra solda.
            row.addView(bubble, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        }

        if (item.role == HeySovraOverlayState.Role.ASSISTANT && item.hasOpenTarget()) {
            LinearLayout card = new LinearLayout(context);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(dp(13), dp(9), dp(13), dp(9));
            card.setBackground(makeRoundedDrawable(
                    Color.parseColor("#2038BDF8"), dp(16), dp(1), Color.parseColor("#5538BDF8")));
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
