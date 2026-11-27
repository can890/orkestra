package app.orkestra.mobile.phonecontrol;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** phone-control.md §2: `scale = min(1, 720 / min(w, h))`, durumsuz geri çevirme. */
public class ScreenScaleTest {
    @Test
    public void portraitPhoneScalesShortEdgeTo720() {
        ScreenScale scale = new ScreenScale(1220, 2712);
        assertEquals(720.0 / 1220.0, scale.scale, 1e-9);
        assertEquals(720, scale.width);
        assertEquals(Math.round(2712 * 720.0 / 1220.0), scale.height);
        assertEquals(0.5902, scale.roundedScale(), 1e-9);
    }

    @Test
    public void landscapeUsesTheShortEdgeToo() {
        ScreenScale scale = new ScreenScale(2712, 1220);
        assertEquals(720, scale.height);
        assertEquals(Math.round(2712 * 720.0 / 1220.0), scale.width);
    }

    @Test
    public void smallScreensAreNotUpscaled() {
        ScreenScale scale = new ScreenScale(600, 1000);
        assertEquals(1.0, scale.scale, 0);
        assertEquals(600, scale.width);
        assertEquals(1000, scale.height);
        assertEquals(300f, scale.toRealX(300), 0);
    }

    @Test
    public void screenCoordinatesMapBackToRealPixels() {
        ScreenScale scale = new ScreenScale(1220, 2712);
        assertEquals(610f, scale.toRealX(360), 0.01f);
        assertEquals(800 * 1220f / 720f, scale.toRealY(800), 0.01f);
        assertEquals(360, scale.toScreen(610));
    }

    @Test
    public void realCoordinatesAreClampedToTheDisplay() {
        ScreenScale scale = new ScreenScale(1220, 2712);
        assertEquals(1219f, scale.toRealX(5000), 0);
        assertEquals(2711f, scale.toRealY(5000), 0);
    }

    @Test
    public void containsChecksTheScreenCoordinateSpace() {
        ScreenScale scale = new ScreenScale(1220, 2712);
        assertTrue(scale.contains(0, 0));
        assertTrue(scale.contains(719, scale.height - 1));
        assertFalse(scale.contains(720, 10));
        assertFalse(scale.contains(10, scale.height));
        assertFalse(scale.contains(-1, 10));
    }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsEmptyDisplay() {
        new ScreenScale(0, 100);
    }
}
