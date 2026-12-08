package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.graphics.Color;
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
import android.view.WindowManager;
import android.view.animation.AccelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import app.orkestra.mobile.R;
import java.util.List;

/**
 * Android sistem geneli (diğer uygulamaların üstünde) aşağıdan yukarıya açılan,
 * göz yormayan sade koyu cam "Hey Sovra" kayan alt paneli (`TYPE_APPLICATION_OVERLAY`).
 */
public final class HeySovraOverlayController {
    private static final String TAG = "HeySovraOverlay";

    public interface Callback {
        void onSendTypedText(String text);
        void onMicPressed();
        void onDismissedByUser();
        void onOpenConversation(String hostId, String conversationId);
    }

    private final Context context;
    private final Handler mainHandler;
    private final WindowManager windowManager;
    private final Callback callback;
    private final HeySovraOverlayState state = new HeySovraOverlayState();

    private FrameLayout overlayRoot;
    private LinearLayout cardContainer;
    private View accentBar;
    private View statusDot;
    private TextView statusTextView;
    private ScrollView messagesScrollView;
    private LinearLayout messagesListLayout;
    private TextView emptyHintView;
    private EditText inputEditText;
    private ImageButton micButton;
    private ImageButton sendButton;

    private boolean attached = false;
    private boolean dismissing = false;
    private final Runnable scheduledAutoDismiss = () -> dismissAnimatedInternal(false);

    public HeySovraOverlayController(Context context, Handler mainHandler, Callback callback) {
        this.context = context.getApplicationContext();
        this.mainHandler = mainHandler != null ? mainHandler : new Handler(Looper.getMainLooper());
        this.windowManager = (WindowManager) this.context.getSystemService(Context.WINDOW_SERVICE);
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

    public boolean isUserComposingText() {
        EditText edit = inputEditText;
        if (edit == null) return false;
        boolean hasFocus = edit.hasFocus();
        Editable text = edit.getText();
        return hasFocus || (text != null && text.toString().trim().length() > 0);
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
            renderStateOnMain();
        });
    }

    public void setPhase(HeySovraOverlayState.Phase phase, String errorMessage) {
        state.setPhase(phase, errorMessage);
        mainHandler.post(() -> {
            if (attached) {
                renderStateOnMain();
            }
        });
    }

    public void appendUserMessage(String text) {
        state.appendUserMessage(text);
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
                windowManager.addView(overlayRoot, buildLayoutParams());
                attached = true;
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
        if (attached && windowManager != null && overlayRoot != null) {
            try {
                windowManager.removeViewImmediate(overlayRoot);
            } catch (Throwable ignored) {
            }
        }
        attached = false;
        dismissing = false;
    }

    private WindowManager.LayoutParams buildLayoutParams() {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        int flags = WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED;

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
        overlayRoot = new FrameLayout(context);
        overlayRoot.setClipChildren(false);
        overlayRoot.setClipToPadding(false);
        overlayRoot.setFocusableInTouchMode(true);
        overlayRoot.setOnTouchListener((v, event) -> {
            if (event.getAction() == MotionEvent.ACTION_OUTSIDE
                    && HeySovraOverlayState.shouldDismissOnOutsideTouch(state.getPhase())
                    && !isUserComposingText()) {
                dismissAnimatedInternal(true);
                return true;
            }
            return false;
        });
        overlayRoot.setOnKeyListener((v, keyCode, event) -> {
            if (keyCode == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
                dismissAnimatedInternal(true);
                return true;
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

        TextView titleView = new TextView(context);
        titleView.setText("Hey Sovra");
        titleView.setTextColor(Color.parseColor("#F8FAFC"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleCol.addView(titleView);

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
        inputEditText.setOnFocusChangeListener((v, hasFocus) -> {
            if (hasFocus) cancelScheduledAutoDismiss();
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
                cancelScheduledAutoDismiss();
                updateSendButtonState();
            }

            @Override
            public void afterTextChanged(Editable s) {}
        });
        LinearLayout.LayoutParams inputLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        composer.addView(inputEditText, inputLp);

        micButton = new ImageButton(context);
        micButton.setImageResource(android.R.drawable.ic_btn_speak_now);
        micButton.setColorFilter(Color.WHITE);
        micButton.setContentDescription("Mikrofonu başlat");
        micButton.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        micButton.setPadding(dp(7), dp(7), dp(7), dp(7));
        micButton.setBackground(makeCircleDrawable(Color.parseColor("#263042")));
        micButton.setOnClickListener(v -> {
            cancelScheduledAutoDismiss();
            if (callback != null) callback.onMicPressed();
        });
        LinearLayout.LayoutParams micLp = new LinearLayout.LayoutParams(dp(34), dp(34));
        micLp.rightMargin = dp(6);
        composer.addView(micButton, micLp);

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
        if (text.isEmpty()) return;
        inputEditText.setText("");
        updateSendButtonState();
        if (callback != null) {
            callback.onSendTypedText(text);
        }
    }

    private void updateSendButtonState() {
        if (sendButton == null || inputEditText == null) return;
        Editable txt = inputEditText.getText();
        boolean hasText = txt != null && !txt.toString().trim().isEmpty();
        sendButton.setEnabled(hasText);
        sendButton.setAlpha(hasText ? 1f : 0.35f);
    }

    private void renderStateOnMain() {
        if (overlayRoot == null) return;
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
            micButton.setBackground(makeCircleDrawable(
                    Color.parseColor(isListening ? "#10B981" : "#263042")));
        }

        if (messagesListLayout != null && messagesScrollView != null) {
            messagesListLayout.removeAllViews();
            List<HeySovraOverlayState.MessageItem> items = state.snapshotMessages();
            if (items.isEmpty()) {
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
            }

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

        updateSendButtonState();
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
            LinearLayout chip = new LinearLayout(context);
            chip.setOrientation(LinearLayout.HORIZONTAL);
            chip.setGravity(Gravity.CENTER_VERTICAL);
            chip.setPadding(dp(11), dp(7), dp(11), dp(7));
            chip.setBackground(makeRoundedDrawable(
                    Color.parseColor("#172536"), dp(13), dp(1), Color.parseColor("#4D38BDF8")));
            chip.setOnClickListener(v -> {
                dismiss();
                if (callback != null) {
                    callback.onOpenConversation(item.hostId, item.conversationId);
                }
            });

            TextView chipText = new TextView(context);
            String label = !item.projectName.isEmpty()
                    ? "Sovra'da Aç · " + item.projectName
                    : "Sovra'da Aç";
            chipText.setText(label);
            chipText.setTextColor(Color.parseColor("#BAE6FD"));
            chipText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            chipText.setMaxLines(1);
            chipText.setEllipsize(TextUtils.TruncateAt.END);
            chip.addView(chipText);

            LinearLayout.LayoutParams chipLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT);
            chipLp.topMargin = dp(6);
            row.addView(chip, chipLp);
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
