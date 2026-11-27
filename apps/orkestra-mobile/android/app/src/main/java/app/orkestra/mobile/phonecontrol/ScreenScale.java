package app.orkestra.mobile.phonecontrol;

/**
 * "Ekran koordinatları" (phone-control.md §2): fiziksel ekran (geçerli yönelim, sistem çubukları
 * dahil) kısa kenarı en çok 720 olacak biçimde küçültülür. Ekran görüntüsü pikselleri, `ui_tree`
 * sınırları ve dokunma girdileri hep bu uzaydadır. Durumsuzdur: her komutta yeniden hesaplanır.
 */
public final class ScreenScale {
    /** Kısa kenarın ekran koordinatındaki en büyük değeri. */
    public static final int TARGET_SHORT_EDGE = 720;

    public final int realWidth;
    public final int realHeight;
    public final double scale;
    /** Ekran koordinatı uzayının genişliği/yüksekliği (ekran görüntüsünün boyutu). */
    public final int width;
    public final int height;

    public ScreenScale(int realWidth, int realHeight) {
        if (realWidth <= 0 || realHeight <= 0) {
            throw new IllegalArgumentException("invalid display size");
        }
        this.realWidth = realWidth;
        this.realHeight = realHeight;
        this.scale = scaleFor(realWidth, realHeight);
        this.width = Math.max(1, (int) Math.round(realWidth * scale));
        this.height = Math.max(1, (int) Math.round(realHeight * scale));
    }

    /** {@code min(1, 720 / min(w, h))}. */
    public static double scaleFor(int realWidth, int realHeight) {
        int shortEdge = Math.min(realWidth, realHeight);
        if (shortEdge <= 0) return 1;
        return Math.min(1.0, (double) TARGET_SHORT_EDGE / shortEdge);
    }

    /** Gerçek piksel → ekran koordinatı (yuvarlanır). */
    public int toScreen(int real) {
        return (int) Math.round(real * scale);
    }

    /** Ekran koordinatı → gerçek piksel (kesirli; jestler kesirli koordinat kabul eder). */
    public float toRealX(int screenX) {
        return clamp((float) (screenX / scale), 0, realWidth - 1);
    }

    public float toRealY(int screenY) {
        return clamp((float) (screenY / scale), 0, realHeight - 1);
    }

    /** Nokta ekran koordinatı uzayının içinde mi? */
    public boolean contains(int x, int y) {
        return x >= 0 && y >= 0 && x < width && y < height;
    }

    /** `hello` için 4 basamağa yuvarlanmış ölçek. */
    public double roundedScale() {
        return Math.round(scale * 10_000d) / 10_000d;
    }

    private static float clamp(float value, float min, float max) {
        return Math.max(min, Math.min(max, value));
    }
}
