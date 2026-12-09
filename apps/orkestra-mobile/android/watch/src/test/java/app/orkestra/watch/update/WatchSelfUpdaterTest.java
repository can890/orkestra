package app.orkestra.watch.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class WatchSelfUpdaterTest {
    private static final String SHA = "4e07957c0e0b83fbe5a98ccd2c10e02b564ba0776690d0c67a665b51f1272503";
    private static final String BASE =
            "https://github.com/can890/orkestra/releases/download/sovra-watch-channel/";

    @Test
    public void parsesValidChannelManifest() {
        WatchSelfUpdater.Manifest m = WatchSelfUpdater.parseManifest("{\"versionCode\":201711,"
                + "\"versionName\":\"1.2.171\",\"url\":\"" + BASE + "sovra-watch-1.2.171-201711.apk\","
                + "\"sha256\":\"" + SHA.toUpperCase() + "\",\"size\":51911788}");
        assertNotNull(m);
        assertEquals(201711L, m.versionCode);
        assertEquals(SHA, m.sha256);
    }

    @Test
    public void rejectsForeignUrlsBadHashesAndAbsurdSizes() {
        assertNull(WatchSelfUpdater.parseManifest("{\"versionCode\":5,\"url\":\"https://evil.example/x.apk\","
                + "\"sha256\":\"" + SHA + "\",\"size\":10}"));
        assertNull(WatchSelfUpdater.parseManifest("{\"versionCode\":5,\"url\":\"" + BASE + "x.apk\","
                + "\"sha256\":\"abc\",\"size\":10}"));
        assertNull(WatchSelfUpdater.parseManifest("{\"versionCode\":5,\"url\":\"" + BASE + "x.apk\","
                + "\"sha256\":\"" + SHA + "\",\"size\":999999999999}"));
        assertNull(WatchSelfUpdater.parseManifest("bozuk"));
    }
}
