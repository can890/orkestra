package app.orkestra.mobile.heysovra;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class HeySovraOverlayHostLabelTest {
    @Test
    public void shortensLongDeviceNames() {
        assertEquals("Mac", HeySovraOverlayController.shortHostLabel("SELIM-MacBook-Air"));
        assertEquals("Mac", HeySovraOverlayController.shortHostLabel("Selim's iMac"));
        assertEquals("Huawei", HeySovraOverlayController.shortHostLabel("huawei-matebook"));
        assertEquals("Ofis", HeySovraOverlayController.shortHostLabel("Ofis-PC.local"));
        assertEquals("Cokuzunbilgis…", HeySovraOverlayController.shortHostLabel("Cokuzunbilgisayaradi"));
        assertEquals("", HeySovraOverlayController.shortHostLabel("  "));
    }
}
