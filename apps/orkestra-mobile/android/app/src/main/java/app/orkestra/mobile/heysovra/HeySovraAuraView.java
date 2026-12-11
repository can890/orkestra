package app.orkestra.mobile.heysovra;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.SweepGradient;
import android.view.View;
import android.view.animation.LinearInterpolator;
import android.widget.FrameLayout;

/**
 * Donanım hızlandırmalı Siri / Apple Intelligence tarzı ışıltılı cam çerçeve,
 * canlı ses dalgalı Sovra küresi ve özel Canvas vektör simgeleri.
 * Eski Gingerbread sistem simgelerini (`android.R.drawable.ic_*`) tamamen ortadan kaldırır.
 */
public final class HeySovraAuraView extends FrameLayout {
    private static final int[] AURA_COLORS_ACTIVE = {
        Color.parseColor("#22D3EE"), // Camgöbeği
        Color.parseColor("#3B82F6"), // Safir mavi
        Color.parseColor("#A855F7"), // Yumuşak mor
        Color.parseColor("#F472B6"), // Pembe parıltı
        Color.parseColor("#34D399"), // Zümrüt
        Color.parseColor("#22D3EE")  // Kesintisiz döngü
    };

    private static final int[] AURA_COLORS_ERROR = {
        Color.parseColor("#FB7185"),
        Color.parseColor("#F43F5E"),
        Color.parseColor("#F97316"),
        Color.parseColor("#FB7185")
    };

    private static final int[] AURA_COLORS_IDLE = {
        Color.parseColor("#38BDF8"),
        Color.parseColor("#6366F1"),
        Color.parseColor("#A78BFA"),
        Color.parseColor("#34D399"),
        Color.parseColor("#38BDF8")
    };

    private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint sheenPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint outerGlowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint borderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint innerRimPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF cardRect = new RectF();
    private final RectF glowRect = new RectF();
    private final Matrix shaderMatrix = new Matrix();

    private SweepGradient activeGradient;
    private SweepGradient errorGradient;
    private SweepGradient idleGradient;
    private LinearGradient topSheenGradient;

    private ValueAnimator rotationAnimator;
    private float angleDeg = 0f;
    private float cornerRadiusPx;
    private float audioLevel = 0f;
    private float smoothedLevel = 0f;
    private HeySovraOverlayState.Phase phase = HeySovraOverlayState.Phase.LISTENING;

    public HeySovraAuraView(Context context) {
        super(context);
        setWillNotDraw(false);
        setClipChildren(false);
        setClipToPadding(false);

        cornerRadiusPx = dp(30f);

        fillPaint.setStyle(Paint.Style.FILL);
        fillPaint.setColor(Color.parseColor("#E80B0F19"));

        sheenPaint.setStyle(Paint.Style.FILL);

        outerGlowPaint.setStyle(Paint.Style.STROKE);
        borderPaint.setStyle(Paint.Style.STROKE);

        innerRimPaint.setStyle(Paint.Style.STROKE);
        innerRimPaint.setStrokeWidth(dp(0.8f));
        innerRimPaint.setColor(Color.parseColor("#24FFFFFF"));

        setupAnimator();
    }

    private void setupAnimator() {
        rotationAnimator = ValueAnimator.ofFloat(0f, 360f);
        rotationAnimator.setDuration(3_200L);
        rotationAnimator.setRepeatCount(ValueAnimator.INFINITE);
        rotationAnimator.setInterpolator(new LinearInterpolator());
        rotationAnimator.addUpdateListener(anim -> {
            angleDeg = (float) anim.getAnimatedValue();
            smoothedLevel += (audioLevel - smoothedLevel) * 0.24f;
            if (Math.abs(smoothedLevel) < 0.002f && audioLevel == 0f) {
                smoothedLevel = 0f;
            }
            invalidate();
        });
    }

    public void setCornerRadiusDp(float radiusDp) {
        float px = dp(radiusDp);
        if (Math.abs(px - cornerRadiusPx) > 0.5f) {
            cornerRadiusPx = px;
            invalidate();
        }
    }

    public void setPhase(HeySovraOverlayState.Phase nextPhase) {
        HeySovraOverlayState.Phase resolved = nextPhase == null ? HeySovraOverlayState.Phase.IDLE : nextPhase;
        if (this.phase == resolved) return;
        this.phase = resolved;
        if (rotationAnimator != null) {
            long targetDuration;
            switch (resolved) {
                case THINKING:
                    targetDuration = 1_900L;
                    break;
                case LISTENING:
                    targetDuration = 2_800L;
                    break;
                case SPEAKING:
                    targetDuration = 3_400L;
                    break;
                case ERROR:
                    targetDuration = 2_400L;
                    break;
                case IDLE:
                default:
                    targetDuration = 6_400L;
                    break;
            }
            if (rotationAnimator.getDuration() != targetDuration) {
                rotationAnimator.setDuration(targetDuration);
            }
        }
        invalidate();
    }

    public void setAudioLevel(float level) {
        this.audioLevel = HeySovraOverlayState.clampAudioLevel(level);
        if (rotationAnimator == null || !rotationAnimator.isRunning()) {
            smoothedLevel = this.audioLevel;
            invalidate();
        }
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        if (w <= 0 || h <= 0) return;
        float cx = w * 0.5f;
        float cy = h * 0.5f;
        activeGradient = new SweepGradient(cx, cy, AURA_COLORS_ACTIVE, null);
        errorGradient = new SweepGradient(cx, cy, AURA_COLORS_ERROR, null);
        idleGradient = new SweepGradient(cx, cy, AURA_COLORS_IDLE, null);
        topSheenGradient = new LinearGradient(
                0f, 0f, 0f, Math.min(h, dp(72f)),
                Color.parseColor("#1AFFFFFF"),
                Color.parseColor("#00FFFFFF"),
                Shader.TileMode.CLAMP);
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        if (rotationAnimator != null && !rotationAnimator.isStarted()) {
            rotationAnimator.start();
        }
    }

    @Override
    protected void onDetachedFromWindow() {
        if (rotationAnimator != null) {
            rotationAnimator.cancel();
        }
        super.onDetachedFromWindow();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) {
            super.onDraw(canvas);
            return;
        }

        float inset = dp(4f);
        cardRect.set(inset, inset, w - inset, h - inset);
        float maxRadius = Math.min(cardRect.width(), cardRect.height()) * 0.5f;
        float r = Math.min(cornerRadiusPx, maxRadius);

        boolean active = phase == HeySovraOverlayState.Phase.LISTENING
                || phase == HeySovraOverlayState.Phase.THINKING
                || phase == HeySovraOverlayState.Phase.SPEAKING;
        float energy = phase == HeySovraOverlayState.Phase.LISTENING ? smoothedLevel : (active ? 0.35f : 0.08f);

        SweepGradient chosen = phase == HeySovraOverlayState.Phase.ERROR
                ? errorGradient
                : (active ? activeGradient : idleGradient);

        if (chosen != null) {
            shaderMatrix.reset();
            shaderMatrix.setRotate(angleDeg, w * 0.5f, h * 0.5f);
            chosen.setLocalMatrix(shaderMatrix);

            // Yumuşak dış aura parıltısı
            outerGlowPaint.setShader(chosen);
            outerGlowPaint.setStrokeWidth(dp(4.8f + energy * 3.0f));
            outerGlowPaint.setAlpha(Math.round((active ? 72f : 34f) + energy * 64f));
            glowRect.set(inset - dp(1.0f), inset - dp(1.0f), w - inset + dp(1.0f), h - inset + dp(1.0f));
            canvas.drawRoundRect(glowRect, r + dp(1f), r + dp(1f), outerGlowPaint);
        }

        // Derin buzlu cam zemin + üst ışık parıltısı
        canvas.drawRoundRect(cardRect, r, r, fillPaint);
        if (topSheenGradient != null) {
            sheenPaint.setShader(topSheenGradient);
            canvas.drawRoundRect(cardRect, r, r, sheenPaint);
        }

        // Keskin dönen Siri kenar şeridi
        if (chosen != null) {
            borderPaint.setShader(chosen);
            borderPaint.setStrokeWidth(dp(active ? (1.8f + energy * 0.8f) : 1.15f));
            borderPaint.setAlpha(Math.round(active ? (205f + energy * 50f) : 120f));
            canvas.drawRoundRect(cardRect, r, r, borderPaint);
        } else {
            canvas.drawRoundRect(cardRect, r, r, innerRimPaint);
        }

        super.onDraw(canvas);
    }

    private float dp(float value) {
        return value * getResources().getDisplayMetrics().density;
    }

    /**
     * Siri tarzı yaşayan ses dalgalı Sovra küresi: dinlerken `audioLevel` ile canlı dalgalanan
     * çok katmanlı ışık halkaları, düşünürken dönen aura yayı, konuşurken ritmik nefes.
     */
    public static final class SovraWaveOrbView extends View {
        private static final int[] ORB_RING_COLORS = {
            Color.parseColor("#22D3EE"),
            Color.parseColor("#3B82F6"),
            Color.parseColor("#C084FC"),
            Color.parseColor("#F472B6"),
            Color.parseColor("#34D399"),
            Color.parseColor("#22D3EE")
        };

        private static final int[] ORB_ERROR_COLORS = {
            Color.parseColor("#FB7185"),
            Color.parseColor("#F43F5E"),
            Color.parseColor("#FB923C"),
            Color.parseColor("#FB7185")
        };

        private final Paint haloPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint corePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint barPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Matrix matrix = new Matrix();

        private SweepGradient activeSweep;
        private SweepGradient errorSweep;
        private RadialGradient coreGlow;
        private ValueAnimator animator;
        private float tick = 0f;
        private float audioLevel = 0f;
        private float smoothLevel = 0f;
        private HeySovraOverlayState.Phase phase = HeySovraOverlayState.Phase.LISTENING;

        public SovraWaveOrbView(Context context) {
            super(context);
            haloPaint.setStyle(Paint.Style.STROKE);
            ringPaint.setStyle(Paint.Style.STROKE);
            corePaint.setStyle(Paint.Style.FILL);
            barPaint.setStyle(Paint.Style.STROKE);
            barPaint.setStrokeCap(Paint.Cap.ROUND);
            barPaint.setColor(Color.parseColor("#F8FAFC"));

            animator = ValueAnimator.ofFloat(0f, (float) (Math.PI * 2.0));
            animator.setDuration(2_600L);
            animator.setRepeatCount(ValueAnimator.INFINITE);
            animator.setInterpolator(new LinearInterpolator());
            animator.addUpdateListener(anim -> {
                tick = (float) anim.getAnimatedValue();
                smoothLevel += (audioLevel - smoothLevel) * 0.28f;
                if (Math.abs(smoothLevel) < 0.002f && audioLevel == 0f) smoothLevel = 0f;
                invalidate();
            });
        }

        public void setPhase(HeySovraOverlayState.Phase nextPhase) {
            this.phase = nextPhase == null ? HeySovraOverlayState.Phase.IDLE : nextPhase;
            invalidate();
        }

        public void setAudioLevel(float level) {
            this.audioLevel = HeySovraOverlayState.clampAudioLevel(level);
            if (animator == null || !animator.isRunning()) {
                smoothLevel = this.audioLevel;
                invalidate();
            }
        }

        @Override
        protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            super.onSizeChanged(w, h, oldw, oldh);
            if (w <= 0 || h <= 0) return;
            float cx = w * 0.5f;
            float cy = h * 0.5f;
            float radius = Math.min(w, h) * 0.5f;
            activeSweep = new SweepGradient(cx, cy, ORB_RING_COLORS, null);
            errorSweep = new SweepGradient(cx, cy, ORB_ERROR_COLORS, null);
            coreGlow = new RadialGradient(
                    cx - radius * 0.14f,
                    cy - radius * 0.16f,
                    radius * 0.72f,
                    new int[] {
                        Color.parseColor("#E0F2FE"),
                        Color.parseColor("#38BDF8"),
                        Color.parseColor("#6366F1"),
                        Color.parseColor("#0F172A")
                    },
                    new float[] {0f, 0.34f, 0.72f, 1f},
                    Shader.TileMode.CLAMP);
        }

        @Override
        protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (animator != null && !animator.isStarted()) {
                animator.start();
            }
        }

        @Override
        protected void onDetachedFromWindow() {
            if (animator != null) {
                animator.cancel();
            }
            super.onDetachedFromWindow();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0) return;

            float cx = w * 0.5f;
            float cy = h * 0.5f;
            float maxR = Math.min(w, h) * 0.5f;
            float breath = (float) (0.5 + 0.5 * Math.sin(tick * 2.0));
            boolean isListening = phase == HeySovraOverlayState.Phase.LISTENING;
            boolean isThinking = phase == HeySovraOverlayState.Phase.THINKING;
            boolean isSpeaking = phase == HeySovraOverlayState.Phase.SPEAKING;
            boolean isError = phase == HeySovraOverlayState.Phase.ERROR;

            float energy = isListening
                    ? Math.max(0.16f + breath * 0.18f, smoothLevel)
                    : (isSpeaking ? 0.30f + breath * 0.34f : (isThinking ? 0.38f : 0.10f));

            SweepGradient sweep = isError ? errorSweep : activeSweep;
            if (sweep != null) {
                matrix.reset();
                float deg = (float) Math.toDegrees(tick) * (isThinking ? 2.0f : 1.0f);
                matrix.setRotate(deg, cx, cy);
                sweep.setLocalMatrix(matrix);
            }

            // Dış nefes alan ses dalgası halkası
            if (sweep != null && (isListening || isSpeaking || isThinking)) {
                haloPaint.setShader(sweep);
                float haloR = maxR * (0.68f + energy * 0.24f);
                haloPaint.setStrokeWidth(Math.max(1.5f, maxR * (0.09f + energy * 0.08f)));
                haloPaint.setAlpha(Math.round(52f + energy * 110f));
                canvas.drawCircle(cx, cy, Math.min(maxR - haloPaint.getStrokeWidth() * 0.5f, haloR), haloPaint);
            }

            // Çekirdek ışık küresi
            float coreR = maxR * (0.56f + energy * 0.10f);
            if (coreGlow != null && !isError) {
                corePaint.setShader(coreGlow);
            } else {
                corePaint.setShader(null);
                corePaint.setColor(isError ? Color.parseColor("#E11D48") : Color.parseColor("#2563EB"));
            }
            canvas.drawCircle(cx, cy, coreR, corePaint);

            // Keskin parlak Siri halka kenarı
            if (sweep != null) {
                ringPaint.setShader(sweep);
                ringPaint.setStrokeWidth(Math.max(1.6f, maxR * 0.10f));
                ringPaint.setAlpha(235);
                canvas.drawCircle(cx, cy, coreR, ringPaint);
            }

            // Merkezde 4 mini canlı ses dalgası çubuğu (dinlerken / konuşurken)
            if (isListening || isSpeaking) {
                float barStroke = Math.max(1.6f, maxR * 0.09f);
                barPaint.setStrokeWidth(barStroke);
                barPaint.setAlpha(235);
                float spacing = coreR * 0.36f;
                float startX = cx - spacing * 1.5f;
                float[] weights = {0.58f, 1.0f, 0.86f, 0.52f};
                for (int i = 0; i < 4; i++) {
                    float wave = (float) Math.abs(Math.sin(tick * 3.0 + i * 1.15));
                    float halfH = coreR * (0.14f + (0.20f + energy * 0.34f) * weights[i] * (0.45f + 0.55f * wave));
                    float x = startX + i * spacing;
                    canvas.drawLine(x, cy - halfH, x, cy + halfH, barPaint);
                }
            }
        }
    }

    /** Modern, pürüzsüz Canvas vektör simgeleri (eski Gingerbread drawable yerine). */
    public static final class SovraVectorIconView extends View {
        public enum IconKind {
            MIC,
            STOP,
            KEYBOARD,
            SEND,
            CLOSE,
            SCREEN,
            CLIPBOARD
        }

        private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF scratchRect = new RectF();
        private final Path scratchPath = new Path();
        private IconKind kind;
        private int iconColor = Color.WHITE;

        public SovraVectorIconView(Context context, IconKind kind) {
            super(context);
            this.kind = kind;
            strokePaint.setStyle(Paint.Style.STROKE);
            strokePaint.setStrokeCap(Paint.Cap.ROUND);
            strokePaint.setStrokeJoin(Paint.Join.ROUND);
            fillPaint.setStyle(Paint.Style.FILL);
        }

        public void setIconKind(IconKind nextKind) {
            if (nextKind == null || nextKind == this.kind) return;
            this.kind = nextKind;
            invalidate();
        }

        public void setIconColor(int color) {
            if (this.iconColor == color) return;
            this.iconColor = color;
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            int w = getWidth() - getPaddingLeft() - getPaddingRight();
            int h = getHeight() - getPaddingTop() - getPaddingBottom();
            if (w <= 0 || h <= 0 || kind == null) return;

            float size = Math.min(w, h);
            float scale = size / 24f;
            float ox = getPaddingLeft() + (w - size) * 0.5f;
            float oy = getPaddingTop() + (h - size) * 0.5f;

            strokePaint.setColor(iconColor);
            strokePaint.setStrokeWidth(Math.max(1.5f, 2.0f * scale));
            fillPaint.setColor(iconColor);

            canvas.save();
            canvas.translate(ox, oy);
            canvas.scale(scale, scale);

            switch (kind) {
                case MIC:
                    scratchRect.set(9f, 2.8f, 15f, 13.2f);
                    canvas.drawRoundRect(scratchRect, 3f, 3f, strokePaint);
                    scratchRect.set(5.5f, 5.5f, 18.5f, 17.2f);
                    canvas.drawArc(scratchRect, 0f, 180f, false, strokePaint);
                    canvas.drawLine(12f, 17.2f, 12f, 21f, strokePaint);
                    canvas.drawLine(8.8f, 21f, 15.2f, 21f, strokePaint);
                    break;
                case STOP:
                    scratchRect.set(6.5f, 6.5f, 17.5f, 17.5f);
                    canvas.drawRoundRect(scratchRect, 2.6f, 2.6f, fillPaint);
                    break;
                case KEYBOARD:
                    scratchRect.set(2.5f, 5.5f, 21.5f, 18.5f);
                    canvas.drawRoundRect(scratchRect, 2.8f, 2.8f, strokePaint);
                    canvas.drawCircle(6.8f, 9.6f, 0.95f, fillPaint);
                    canvas.drawCircle(10.2f, 9.6f, 0.95f, fillPaint);
                    canvas.drawCircle(13.8f, 9.6f, 0.95f, fillPaint);
                    canvas.drawCircle(17.2f, 9.6f, 0.95f, fillPaint);
                    canvas.drawCircle(8.4f, 12.6f, 0.95f, fillPaint);
                    canvas.drawCircle(12f, 12.6f, 0.95f, fillPaint);
                    canvas.drawCircle(15.6f, 12.6f, 0.95f, fillPaint);
                    canvas.drawLine(8f, 15.6f, 16f, 15.6f, strokePaint);
                    break;
                case SEND:
                    canvas.drawLine(12f, 18.5f, 12f, 5.5f, strokePaint);
                    scratchPath.reset();
                    scratchPath.moveTo(6.5f, 11f);
                    scratchPath.lineTo(12f, 5.5f);
                    scratchPath.lineTo(17.5f, 11f);
                    canvas.drawPath(scratchPath, strokePaint);
                    break;
                case CLOSE:
                    canvas.drawLine(6.8f, 6.8f, 17.2f, 17.2f, strokePaint);
                    canvas.drawLine(17.2f, 6.8f, 6.8f, 17.2f, strokePaint);
                    break;
                case SCREEN:
                    scratchRect.set(3.2f, 4.5f, 20.8f, 16.5f);
                    canvas.drawRoundRect(scratchRect, 2.4f, 2.4f, strokePaint);
                    canvas.drawLine(8.5f, 20f, 15.5f, 20f, strokePaint);
                    canvas.drawLine(12f, 16.5f, 12f, 20f, strokePaint);
                    break;
                case CLIPBOARD:
                    scratchRect.set(5.5f, 5.2f, 18.5f, 20.5f);
                    canvas.drawRoundRect(scratchRect, 2.2f, 2.2f, strokePaint);
                    scratchRect.set(8.8f, 3.2f, 15.2f, 6.8f);
                    canvas.drawRoundRect(scratchRect, 1.3f, 1.3f, strokePaint);
                    canvas.drawLine(8.8f, 11.2f, 15.2f, 11.2f, strokePaint);
                    canvas.drawLine(8.8f, 15f, 13.6f, 15f, strokePaint);
                    break;
            }

            canvas.restore();
        }
    }
}
