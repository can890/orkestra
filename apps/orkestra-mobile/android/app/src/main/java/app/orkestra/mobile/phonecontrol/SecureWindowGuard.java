package app.orkestra.mobile.phonecontrol;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Güvenli pencere (FLAG_SECURE: bankacılık, parola yöneticisi, doğrulayıcı…) koruması.
 *
 * Android böyle bir pencerenin ekran görüntüsünü engeller; ama erişilebilirlik ağacı aynı içeriği
 * (bakiye, tek kullanımlık kod) metin olarak verir ve dokunma/yazma da serbesttir. Ekran görüntüsü
 * "güvenli pencere" hatasıyla dönünce o uygulama ön planda kaldığı sürece ekranı OKUYAN ve ekrana
 * GİRDİ veren araçlar reddedilir. Uygulamadan çıkmaya yarayanlar (`press`, `open_app`) ile yeni
 * ekran görüntüsü serbesttir; ön plandaki uygulama değişince ya da ekran görüntüsü yeniden
 * alınabilince kilit kalkar.
 */
final class SecureWindowGuard {
    static final String BLOCKED =
            "This app shows a secure window (e.g. banking, passwords or one-time codes), so Sovra does not read it "
                    + "or type into it. Leave the app (press back or home, or open another app) or ask the user "
                    + "to do this step themselves.";

    private static final Set<String> GUARDED = new HashSet<>(Arrays.asList(
            PhoneCommand.UI_TREE, PhoneCommand.TAP, PhoneCommand.LONG_PRESS,
            PhoneCommand.SWIPE, PhoneCommand.TYPE_TEXT));

    /** Güvenli pencere görülen uygulama paketi; kilit yoksa `null`. */
    private String securePackage;

    /** Ekran görüntüsü "güvenli pencere" hatası verdi. */
    synchronized void onSecureWindow(String foregroundPackage) {
        securePackage = normalize(foregroundPackage);
    }

    /** Ekran görüntüsü başarıyla alındı: ekran artık güvenli değil. */
    synchronized void onScreenshotOk() {
        securePackage = null;
    }

    /** Araç, şu an ön plandaki uygulamada reddedilmeli mi? Uygulama değiştiyse kilidi kaldırır. */
    synchronized boolean blocks(String tool, String foregroundPackage) {
        if (securePackage == null) return false;
        if (!securePackage.equals(normalize(foregroundPackage))) {
            securePackage = null;
            return false;
        }
        return GUARDED.contains(tool);
    }

    private static String normalize(String pkg) {
        return pkg == null ? "unknown" : pkg;
    }
}
