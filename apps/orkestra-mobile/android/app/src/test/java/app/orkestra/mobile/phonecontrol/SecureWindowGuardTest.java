package app.orkestra.mobile.phonecontrol;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/** Güvenli pencere görülen uygulamada ekran okuma ve girdi araçları reddedilir. */
public class SecureWindowGuardTest {
    private static final String BANK = "com.example.bank";

    @Test
    public void nothingIsBlockedBeforeASecureWindowIsSeen() {
        SecureWindowGuard guard = new SecureWindowGuard();
        assertFalse(guard.blocks(PhoneCommand.UI_TREE, BANK));
        assertFalse(guard.blocks(PhoneCommand.TAP, BANK));
    }

    @Test
    public void readingAndInputAreBlockedWhileTheSecureAppStaysInFront() {
        SecureWindowGuard guard = new SecureWindowGuard();
        guard.onSecureWindow(BANK);
        for (String tool : new String[] {PhoneCommand.UI_TREE, PhoneCommand.TAP, PhoneCommand.LONG_PRESS,
                PhoneCommand.SWIPE, PhoneCommand.TYPE_TEXT}) {
            assertTrue(tool, guard.blocks(tool, BANK));
        }
    }

    @Test
    public void leavingTheAppStaysPossible() {
        SecureWindowGuard guard = new SecureWindowGuard();
        guard.onSecureWindow(BANK);
        for (String tool : new String[] {PhoneCommand.PRESS, PhoneCommand.OPEN_APP, PhoneCommand.SCREENSHOT,
                PhoneCommand.LIST_APPS}) {
            assertFalse(tool, guard.blocks(tool, BANK));
        }
    }

    @Test
    public void theLockEndsWhenAnotherAppComesToTheFront() {
        SecureWindowGuard guard = new SecureWindowGuard();
        guard.onSecureWindow(BANK);
        assertFalse(guard.blocks(PhoneCommand.UI_TREE, "com.android.launcher"));
        // Kilit kalktı: aynı uygulamaya dönülse de yeni bir güvenli pencere görülene dek serbest.
        assertFalse(guard.blocks(PhoneCommand.UI_TREE, BANK));
    }

    @Test
    public void aSuccessfulScreenshotEndsTheLock() {
        SecureWindowGuard guard = new SecureWindowGuard();
        guard.onSecureWindow(BANK);
        guard.onScreenshotOk();
        assertFalse(guard.blocks(PhoneCommand.UI_TREE, BANK));
    }

    @Test
    public void anUnknownForegroundPackageIsTreatedAsOneApp() {
        SecureWindowGuard guard = new SecureWindowGuard();
        guard.onSecureWindow(null);
        assertTrue(guard.blocks(PhoneCommand.UI_TREE, null));
        assertTrue(guard.blocks(PhoneCommand.TYPE_TEXT, "unknown"));
        assertFalse(guard.blocks(PhoneCommand.UI_TREE, BANK));
    }
}
