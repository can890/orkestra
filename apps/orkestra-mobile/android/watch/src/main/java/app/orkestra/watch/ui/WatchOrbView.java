package app.orkestra.watch.ui;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.Shader;
import android.os.SystemClock;
import android.view.View;
import app.orkestra.watch.service.WatchSessionHub;

/**
 * Galaxy Watch 8 Classic yuvarlak Super AMOLED ekranı ve döner çerçevesi (bezel) için özel tasarlanmış
 * 60 FPS donanım hızlandırmalı Sovra Aurora Küresi + 60 bölmeli kronograf halka görünümü.
 */
public final class WatchOrbView extends View {
    private static final int TICK_COUNT = 60;

    private final Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint tickPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint haloPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint corePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint logoNodePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint logoStrokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pageDotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path bracketPath = new Path();

    private WatchSessionHub.Phase phase = WatchSessionHub.Phase.STANDBY;
    private float targetLevel = 0f;
    private float smoothLevel = 0f;
    private int activePage = 0;
    private int totalPages = 3;
    private boolean showCenterOrb = true;

    private int cachedW = 0;
    private int cachedH = 0;
    private RadialGradient bgGradient;

    public WatchOrbView(Context context) {
        super(context);
        float density = context.getResources().getDisplayMetrics().density;

        tickPaint.setStyle(Paint.Style.STROKE);
        tickPaint.setStrokeCap(Paint.Cap.ROUND);
        tickPaint.setStrokeWidth(1.6f * density);

        ringPaint.setStyle(Paint.Style.STROKE);
        ringPaint.setStrokeWidth(1.8f * density);

        haloPaint.setStyle(Paint.Style.FILL);
        corePaint.setStyle(Paint.Style.FILL);

        logoNodePaint.setStyle(Paint.Style.FILL);
        logoNodePaint.setColor(Color.WHITE);

        logoStrokePaint.setStyle(Paint.Style.STROKE);
        logoStrokePaint.setStrokeCap(Paint.Cap.ROUND);
        logoStrokePaint.setStrokeJoin(Paint.Join.ROUND);
        logoStrokePaint.setStrokeWidth(2.0f * density);
        logoStrokePaint.setColor(Color.argb(235, 226, 232, 240));

        pageDotPaint.setStyle(Paint.Style.FILL);
    }

    public void setPhase(WatchSessionHub.Phase nextPhase) {
        if (nextPhase == null) nextPhase = WatchSessionHub.Phase.STANDBY;
        if (this.phase != nextPhase) {
            this.phase = nextPhase;
            postInvalidateOnAnimation();
        }
    }

    public void setAudioLevel(float level) {
        this.targetLevel = Math.max(0f, Math.min(1f, level));
        // Beklemede ortam sesi (TV/müzik) küreyi 60 FPS çizdirip pili bitiriyordu: yalnız canlı fazlarda çiz.
        if (isLivePhase()) postInvalidateOnAnimation();
    }

    private boolean isLivePhase() {
        return phase == WatchSessionHub.Phase.LISTENING
                || phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN
                || phase == WatchSessionHub.Phase.THINKING
                || phase == WatchSessionHub.Phase.SPEAKING
                || phase == WatchSessionHub.Phase.TASK_DONE;
    }

    public void setActivePage(int page, int count, boolean showOrb) {
        this.activePage = page;
        this.totalPages = Math.max(1, count);
        this.showCenterOrb = showOrb;
        postInvalidateOnAnimation();
    }

    /** Kullanıcının dokunuşu merkez kürenin içinde mi? */
    public boolean isTouchInsideOrb(float x, float y) {
        if (!showCenterOrb) return false;
        float cx = getWidth() * 0.5f;
        float cy = getHeight() * 0.45f;
        float r = Math.min(getWidth(), getHeight()) * 0.27f;
        float dx = x - cx;
        float dy = y - cy;
        return (dx * dx + dy * dy) <= (r * r);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        float density = getResources().getDisplayMetrics().density;
        float cx = w * 0.5f;
        float cy = h * 0.5f;
        float minDim = Math.min(w, h);

        if (w != cachedW || h != cachedH || bgGradient == null) {
            cachedW = w;
            cachedH = h;
            bgGradient = new RadialGradient(
                    cx,
                    h * 0.45f,
                    minDim * 0.54f,
                    new int[]{
                        Color.rgb(12, 16, 24),
                        Color.rgb(5, 7, 11),
                        Color.BLACK
                    },
                    new float[]{0f, 0.72f, 1f},
                    Shader.TileMode.CLAMP);
            bgPaint.setShader(bgGradient);
        }

        // 1. Tam OLED saf siyah kenarlı derin obsidyen arka plan
        canvas.drawRect(0, 0, w, h, bgPaint);

        long now = SystemClock.uptimeMillis();
        double t = now / 1000.0;
        smoothLevel += (targetLevel - smoothLevel) * 0.24f;

        int accentPrimary = primaryColorForPhase(phase);
        int accentSecondary = secondaryColorForPhase(phase);

        // 2. Dış çerçeve: 60 bölmeli Galaxy Watch Classic kronograf indeksleri
        float outerR = minDim * 0.5f - (3.5f * density);
        double cometAngle = (t * 2.4) % (Math.PI * 2.0);

        for (int i = 0; i < TICK_COUNT; i++) {
            // Üst 12 yönündeki 3 nokta sayfa göstergesine ayrılır
            if (i == 59 || i == 0 || i == 1) continue;

            double angle = (i * Math.PI * 2.0 / TICK_COUNT) - (Math.PI * 0.5);
            boolean major = (i % 5 == 0);
            float baseLen = (major ? 6.5f : 3.6f) * density;
            float extraLen = 0f;
            int alpha = major ? 86 : 44;
            int tickColor = Color.rgb(148, 163, 184);

            if (phase == WatchSessionHub.Phase.LISTENING
                    || phase == WatchSessionHub.Phase.FOLLOWUP_LISTEN) {
                double wave = 0.5 + 0.5 * Math.sin(angle * 3.0 - t * 5.2);
                float amp = (float) (smoothLevel * (0.55 + 0.45 * wave));
                extraLen = amp * 6.5f * density;
                alpha = Math.min(255, (int) (75 + amp * 180));
                tickColor = blendColors(accentPrimary, accentSecondary, (float) wave);
            } else if (phase == WatchSessionHub.Phase.THINKING) {
                double normalized = (i * Math.PI * 2.0 / TICK_COUNT);
                double diff = angularDistance(normalized, cometAngle);
                if (diff < 0.95) {
                    float glow = (float) (1.0 - diff / 0.95);
                    extraLen = glow * 5.0f * density;
                    alpha = Math.min(255, (int) (60 + glow * 195));
                    tickColor = blendColors(accentSecondary, accentPrimary, glow);
                }
            } else if (phase == WatchSessionHub.Phase.SPEAKING
                    || phase == WatchSessionHub.Phase.TASK_DONE) {
                double pulse = 0.5 + 0.5 * Math.sin(t * 3.8 + i * 0.21);
                float amp = Math.max(0.22f, smoothLevel) * (float) pulse;
                extraLen = amp * 4.5f * density;
                alpha = Math.min(245, (int) (70 + amp * 165));
                tickColor = accentPrimary;
            }

            float r1 = outerR - baseLen - extraLen;
            float cos = (float) Math.cos(angle);
            float sin = (float) Math.sin(angle);
            tickPaint.setColor(withAlpha(tickColor, alpha));
            tickPaint.setStrokeWidth((major ? 1.9f : 1.25f) * density);
            canvas.drawLine(
                    cx + cos * r1,
                    cy + sin * r1,
                    cx + cos * outerR,
                    cy + sin * outerR,
                    tickPaint);
        }

        // 3. Saat 12 yönünde 3 sayfa noktası (Asistan · Görevler · Kontrol)
        float dotSpacing = 8.5f * density;
        float dotY = (7.5f * density);
        for (int p = 0; p < totalPages; p++) {
            float dotX = cx + (p - (totalPages - 1) * 0.5f) * dotSpacing;
            boolean selected = (p == activePage);
            pageDotPaint.setColor(selected ? accentPrimary : Color.argb(85, 148, 163, 184));
            canvas.drawCircle(dotX, dotY, (selected ? 2.6f : 1.7f) * density, pageDotPaint);
        }

        // 4. Merkez yaşayan Sovra Küresi (yalnızca Ana Sesli Asistan ekranında çizilir)
        if (showCenterOrb) {
            float orbCx = cx;
            float orbCy = h * 0.43f;
            float breath = (float) (0.5 + 0.5 * Math.sin(t * 2.2));
            float baseRadius = minDim * 0.175f;
            float dynamicBoost = smoothLevel * minDim * 0.055f + breath * minDim * 0.008f;
            float coreR = baseRadius + dynamicBoost * 0.35f;

            // Dış yumuşak plazma halesi
            float haloR = coreR * (1.72f + smoothLevel * 0.38f + breath * 0.08f);
            RadialGradient haloGrad = new RadialGradient(
                    orbCx,
                    orbCy,
                    Math.max(1f, haloR),
                    new int[]{
                        withAlpha(accentPrimary, (int) (88 + smoothLevel * 95)),
                        withAlpha(accentSecondary, 34),
                        Color.TRANSPARENT
                    },
                    new float[]{0.15f, 0.62f, 1f},
                    Shader.TileMode.CLAMP);
            haloPaint.setShader(haloGrad);
            canvas.drawCircle(orbCx, orbCy, haloR, haloPaint);

            // İki eşmerkezli canlı ses halkası
            ringPaint.setColor(withAlpha(accentPrimary, (int) (135 + smoothLevel * 100)));
            ringPaint.setStrokeWidth(1.7f * density);
            canvas.drawCircle(orbCx, orbCy, coreR * (1.20f + smoothLevel * 0.22f), ringPaint);

            ringPaint.setColor(withAlpha(accentSecondary, (int) (75 + breath * 65)));
            ringPaint.setStrokeWidth(1.1f * density);
            canvas.drawCircle(orbCx, orbCy, coreR * (1.40f + smoothLevel * 0.32f + breath * 0.05f), ringPaint);

            // İç obsidyen cam küre
            RadialGradient coreGrad = new RadialGradient(
                    orbCx - coreR * 0.24f,
                    orbCy - coreR * 0.26f,
                    Math.max(1f, coreR * 1.28f),
                    new int[]{
                        blendColors(Color.rgb(32, 42, 60), accentPrimary, 0.32f),
                        Color.rgb(14, 18, 26),
                        Color.rgb(8, 10, 15)
                    },
                    new float[]{0f, 0.68f, 1f},
                    Shader.TileMode.CLAMP);
            corePaint.setShader(coreGrad);
            canvas.drawCircle(orbCx, orbCy, coreR, corePaint);

            // Küre ince parlak kenar çizgisi
            ringPaint.setColor(withAlpha(accentPrimary, 195));
            ringPaint.setStrokeWidth(1.5f * density);
            canvas.drawCircle(orbCx, orbCy, coreR, ringPaint);

            // Merkezde özgün Sovra 3 düğüm + <> sembolü
            drawSovraEmblem(canvas, orbCx, orbCy, coreR * 0.50f, accentPrimary);
        }

        // Canlı fazlarda 60 FPS akıcı animasyon; beklemede küre sabit durur (yalnız durum
        // değişince çizilir), sürekli yeniden çizim pili gereksiz yere tüketiyordu.
        if (isLivePhase()) {
            postInvalidateOnAnimation();
        } else if (smoothLevel > 0.02f) {
            // Canlı fazdan çıkışta ses halkasını yumuşakça söndür, sonra dur.
            targetLevel = 0f;
            postInvalidateOnAnimation();
        }
    }

    private void drawSovraEmblem(Canvas canvas, float cx, float cy, float span, int accent) {
        float nodeR = Math.max(2.5f, span * 0.16f);
        float topY = cy - span * 0.64f;
        float botY = cy + span * 0.58f;
        float sideX = span * 0.66f;

        logoStrokePaint.setColor(blendColors(Color.WHITE, accent, 0.25f));
        logoStrokePaint.setStrokeWidth(Math.max(1.8f, span * 0.12f));

        // Sol '<' ve sağ '>' bağlayıcıları
        bracketPath.reset();
        float bMidY = cy + span * 0.02f;
        float bH = span * 0.26f;
        float bIn = span * 0.14f;
        float bOut = span * 0.40f;
        bracketPath.moveTo(cx - bIn, bMidY - bH);
        bracketPath.lineTo(cx - bOut, bMidY);
        bracketPath.lineTo(cx - bIn, bMidY + bH);
        bracketPath.moveTo(cx + bIn, bMidY - bH);
        bracketPath.lineTo(cx + bOut, bMidY);
        bracketPath.lineTo(cx + bIn, bMidY + bH);
        canvas.drawPath(bracketPath, logoStrokePaint);

        // 3 düğüm (üst, sol-alt, sağ-alt)
        logoNodePaint.setColor(Color.WHITE);
        canvas.drawCircle(cx, topY, nodeR, logoNodePaint);
        canvas.drawCircle(cx - sideX, botY, nodeR, logoNodePaint);
        canvas.drawCircle(cx + sideX, botY, nodeR, logoNodePaint);
    }

    private static int primaryColorForPhase(WatchSessionHub.Phase phase) {
        switch (phase) {
            case LISTENING:
            case FOLLOWUP_LISTEN:
                return Color.rgb(56, 189, 248); // Elektrik Camgöbeği
            case THINKING:
                return Color.rgb(167, 139, 250); // Aurora Mor
            case SPEAKING:
                return Color.rgb(45, 212, 191); // Turkuaz Ses
            case TASK_DONE:
                return Color.rgb(52, 211, 153); // Zümrüt Tamamlandı
            case ERROR:
                return Color.rgb(251, 113, 133); // Mercan Hata
            case OFFLINE:
            case UNPAIRED:
                return Color.rgb(251, 191, 36); // Kehribar Uyarı
            case OFF:
                return Color.rgb(100, 116, 139);
            case STANDBY:
            default:
                return Color.rgb(96, 165, 250); // Sakin Safir
        }
    }

    private static int secondaryColorForPhase(WatchSessionHub.Phase phase) {
        switch (phase) {
            case LISTENING:
            case FOLLOWUP_LISTEN:
                return Color.rgb(52, 211, 153);
            case THINKING:
                return Color.rgb(56, 189, 248);
            case SPEAKING:
            case TASK_DONE:
                return Color.rgb(56, 189, 248);
            case ERROR:
                return Color.rgb(244, 63, 94);
            default:
                return Color.rgb(129, 140, 248);
        }
    }

    private static double angularDistance(double a, double b) {
        double diff = Math.abs(a - b) % (Math.PI * 2.0);
        return diff > Math.PI ? (Math.PI * 2.0 - diff) : diff;
    }

    private static int withAlpha(int color, int alpha) {
        int clamped = Math.max(0, Math.min(255, alpha));
        return Color.argb(clamped, Color.red(color), Color.green(color), Color.blue(color));
    }

    private static int blendColors(int c1, int c2, float ratio) {
        float r = Math.max(0f, Math.min(1f, ratio));
        float ir = 1f - r;
        return Color.rgb(
                (int) (Color.red(c1) * ir + Color.red(c2) * r),
                (int) (Color.green(c1) * ir + Color.green(c2) * r),
                (int) (Color.blue(c1) * ir + Color.blue(c2) * r));
    }
}
