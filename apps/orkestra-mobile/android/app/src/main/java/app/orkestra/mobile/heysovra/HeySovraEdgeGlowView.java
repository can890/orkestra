package app.orkestra.mobile.heysovra;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.ComposeShader;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.Shader;
import android.os.Build;
import android.view.View;
import android.view.animation.LinearInterpolator;

/**
 * Gemini / Siri tarzı ekranın alt kenarından yükselen renkli parıltı.
 * Renkler yatayda yavaşça akar, yoğunluk konuşmanın ses seviyesiyle nabız gibi artar.
 * Yalnız pencere ekrandayken canlandırılır; kapanınca animasyon durur (pil dostu).
 */
public final class HeySovraEdgeGlowView extends View {
    // Yumuşak, soluk mavi-lila; gökkuşağı yerine sakin bir ışık.
    private static final int[] GLOW_COLORS = {
        0xFF8FAEEA, // soluk mavi
        0xFFA79FE6, // lavanta
        0xFFB9A9EA, // açık lila
        0xFF9CC0EC, // buz mavisi
        0xFF8FAEEA,
    };

    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.DITHER_FLAG);
    private final Matrix shiftMatrix = new Matrix();
    private LinearGradient fadeShader;
    private LinearGradient colorShader;
    private ValueAnimator flowAnimator;
    private float flowPhase = 0f;
    private float level = 0f;

    public HeySovraEdgeGlowView(Context context) {
        super(context);
        setClickable(false);
        setFocusable(false);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            // Eski sürümlerde aynı türden iki gölgelendiricinin birleşimi donanımda çizilmez.
            setLayerType(LAYER_TYPE_SOFTWARE, null);
        }
        applyLevelAlpha();
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        if (w <= 0 || h <= 0) return;
        fadeShader = new LinearGradient(
                0f, 0f, 0f, h,
                new int[] {0x00FFFFFF, 0x1EFFFFFF, 0x5CFFFFFF, 0x8CFFFFFF},
                new float[] {0f, 0.45f, 0.82f, 1f},
                Shader.TileMode.CLAMP);
        colorShader = new LinearGradient(
                0f, 0f, w * 1.6f, 0f, GLOW_COLORS, null, Shader.TileMode.MIRROR);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        if (fadeShader == null || colorShader == null) return;
        shiftMatrix.setTranslate(-flowPhase * getWidth() * 1.6f, 0f);
        colorShader.setLocalMatrix(shiftMatrix);
        paint.setShader(new ComposeShader(fadeShader, colorShader, PorterDuff.Mode.MULTIPLY));
        canvas.drawRect(0f, 0f, getWidth(), getHeight(), paint);
    }

    /** Konuşma ses seviyesi (0..1); parıltı yoğunluğunu yumuşakça günceller. */
    public void setLevel(float value) {
        float clamped = Math.max(0f, Math.min(1f, value));
        // Çok yavaş yumuşatma: ses titreşimleri ışığı yakıp söndürmesin, yalnız nefes gibi artsın.
        level = level * 0.94f + clamped * 0.06f;
        applyLevelAlpha();
    }

    private void applyLevelAlpha() {
        float target = 0.7f + level * 0.15f;
        if (Math.abs(getAlpha() - target) > 0.01f) setAlpha(target);
    }

    public void start() {
        if (flowAnimator != null && flowAnimator.isRunning()) return;
        flowAnimator = ValueAnimator.ofFloat(0f, 1f);
        flowAnimator.setDuration(7_000L);
        flowAnimator.setRepeatCount(ValueAnimator.INFINITE);
        flowAnimator.setInterpolator(new LinearInterpolator());
        flowAnimator.addUpdateListener(anim -> {
            flowPhase = (float) anim.getAnimatedValue();
            invalidate();
        });
        flowAnimator.start();
    }

    public void stop() {
        if (flowAnimator != null) {
            flowAnimator.cancel();
            flowAnimator = null;
        }
        level = 0f;
    }

    @Override
    protected void onDetachedFromWindow() {
        stop();
        super.onDetachedFromWindow();
    }
}
