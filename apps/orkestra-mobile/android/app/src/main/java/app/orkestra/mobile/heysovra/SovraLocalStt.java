package app.orkestra.mobile.heysovra;

import android.content.Context;
import android.util.Log;
import com.k2fsa.sherpa.onnx.EndpointConfig;
import com.k2fsa.sherpa.onnx.EndpointRule;
import com.k2fsa.sherpa.onnx.FeatureConfig;
import com.k2fsa.sherpa.onnx.OnlineModelConfig;
import com.k2fsa.sherpa.onnx.OnlineRecognizer;
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OnlineRecognizerResult;
import com.k2fsa.sherpa.onnx.OnlineStream;
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Cihaz içi akışlı Türkçe konuşma tanıma (sherpa-onnx + mihuai/turkish-stt-66m-v2 zipformer transducer).
 *
 * <p>Mac uyandırma daemon'ıyla aynı model kullanılır: "Hey Sovra" sunucuya ses göndermeden
 * söylendiği anda yerelde yakalanır, ardından gelen komut kelime kelime canlı yazıya dökülür ve
 * masaüstüne ses klibi yerine doğrudan düz metin gider (yükleme + uzak STT gecikmesi sıfırlanır).
 *
 * <p>Model ilk açılışta (yaklaşık 71 MB) Hugging Face'ten sabit bir revizyonla bir kez indirilir;
 * hazır olana kadar servis eski DSP kapılı uzak kontrol yoluna temizce düşer.
 */
public final class SovraLocalStt {
    private static final String TAG = "SovraLocalStt";

    public static final int SAMPLE_RATE = 16_000;
    static final String MODEL_REVISION = "e93f4b6269d2b13329e0c031c9fdb6d1f2b29e7a";
    static final String MODEL_BASE_URL =
            "https://huggingface.co/mihuai/turkish-stt-66m-v2/resolve/" + MODEL_REVISION + "/";
    static final String MODEL_DIR_NAME = "sovra-stt/turkish-stt-66m-v2";
    static final String[] MODEL_FILES = {
        "tokens.txt", "decoder.int8.onnx", "joiner.int8.onnx", "encoder.int8.onnx"
    };
    static final long[] MODEL_MIN_BYTES = {1_000L, 100_000L, 100_000L, 50_000_000L};
    static final String[] BASE_HOTWORDS = {"Hey Sovra", "Dur Sovra", "Sovra"};

    private static final long RETRY_BACKOFF_MS = 3 * 60_000L;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final float TAIL_FLUSH_SECONDS = 0.3f;

    public enum State {
        IDLE,
        DOWNLOADING,
        LOADING,
        READY,
        ERROR
    }

    private static final Object LOCK = new Object();
    private static volatile State state = State.IDLE;
    private static volatile int downloadPercent = 0;
    private static volatile String lastError = "";
    private static volatile SovraLocalStt instance;
    private static Thread prepareThread;
    private static long lastFailureAtMs = 0L;
    private static final java.util.concurrent.atomic.AtomicBoolean DEBUG_RUNNING =
            new java.util.concurrent.atomic.AtomicBoolean(false);

    private final OnlineRecognizer recognizer;
    private final String hotwords;
    private final File modelDir;

    private SovraLocalStt(OnlineRecognizer recognizer, String hotwords, File modelDir) {
        this.recognizer = recognizer;
        this.hotwords = hotwords == null ? "" : hotwords;
        this.modelDir = modelDir;
    }

    /** Model yüklüyse motoru döndürür; değilse {@code null} (çağıran uzak yola düşer). */
    public static SovraLocalStt getIfReady() {
        return instance;
    }

    public static State getState() {
        return state;
    }

    public static int getDownloadPercent() {
        return downloadPercent;
    }

    public static String getLastError() {
        return lastError;
    }

    /** Kısa, kullanıcıya gösterilebilir durum metni (bildirim / ayarlar için). */
    public static String describeState() {
        switch (state) {
            case DOWNLOADING:
                return "Yerel ses modeli indiriliyor %" + downloadPercent;
            case LOADING:
                return "Yerel ses modeli yükleniyor";
            case READY:
                return "Yerel ses modeli hazır";
            case ERROR:
                return "Yerel ses modeli hazır değil";
            default:
                return "";
        }
    }

    /**
     * Modeli gerekirse indirip arka planda yükler (tek uçuş). Hazırsa motoru anında döndürür,
     * aksi halde {@code null} döner ve hazırlık arka planda sürer.
     */
    public static SovraLocalStt ensurePrepared(Context context) {
        SovraLocalStt ready = instance;
        if (ready != null || context == null) return ready;
        synchronized (LOCK) {
            if (instance != null) return instance;
            if (prepareThread != null && prepareThread.isAlive()) return null;
            if (state == State.ERROR && System.currentTimeMillis() - lastFailureAtMs < RETRY_BACKOFF_MS) {
                return null;
            }
            final Context app = context.getApplicationContext();
            prepareThread = new Thread(() -> prepareBlocking(app), "sovra-local-stt-prepare");
            prepareThread.setDaemon(true);
            prepareThread.setPriority(Thread.MIN_PRIORITY);
            prepareThread.start();
        }
        return null;
    }

    private static void prepareBlocking(Context context) {
        try {
            File dir = findModelDir(context);
            if (dir == null) {
                state = State.DOWNLOADING;
                downloadPercent = 0;
                dir = new File(context.getFilesDir(), MODEL_DIR_NAME);
                downloadModel(dir);
            }
            state = State.LOADING;
            long t0 = System.currentTimeMillis();
            SovraLocalStt engine = load(dir);
            instance = engine;
            state = State.READY;
            lastError = "";
            Log.i(TAG, "Local streaming STT ready dir=" + dir + " loadMs=" + (System.currentTimeMillis() - t0)
                    + " hotwords=" + engine.hotwords.replace('\n', '|'));
        } catch (Throwable error) {
            state = State.ERROR;
            lastError = error.getClass().getSimpleName() + ": " + error.getMessage();
            lastFailureAtMs = System.currentTimeMillis();
            Log.w(TAG, "Local streaming STT unavailable: " + lastError);
        }
    }

    /** Dahili ve harici uygulama dizinlerinde eksiksiz model klasörünü arar. */
    static File findModelDir(Context context) {
        List<File> candidates = new ArrayList<>();
        candidates.add(new File(context.getFilesDir(), MODEL_DIR_NAME));
        File external = context.getExternalFilesDir(null);
        if (external != null) candidates.add(new File(external, MODEL_DIR_NAME));
        for (File dir : candidates) {
            if (isCompleteModelDir(dir)) return dir;
        }
        return null;
    }

    static boolean isCompleteModelDir(File dir) {
        if (dir == null || !dir.isDirectory()) return false;
        for (int i = 0; i < MODEL_FILES.length; i++) {
            File f = new File(dir, MODEL_FILES[i]);
            if (!f.isFile() || f.length() < MODEL_MIN_BYTES[i]) return false;
        }
        return true;
    }

    private static void downloadModel(File dir) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("Model klasörü oluşturulamadı: " + dir);
        }
        for (int i = 0; i < MODEL_FILES.length; i++) {
            File target = new File(dir, MODEL_FILES[i]);
            if (target.isFile() && target.length() >= MODEL_MIN_BYTES[i]) continue;
            final int fileIndex = i;
            downloadFile(MODEL_BASE_URL + MODEL_FILES[i], target, MODEL_MIN_BYTES[i], (done, total) -> {
                // İlk üç dosya çok küçük; ilerlemeyi ağırlıklı olarak kodlayıcı dosyası belirler.
                int base = fileIndex * 2;
                int span = fileIndex == MODEL_FILES.length - 1 ? 100 - base : 2;
                int pct = total > 0 ? (int) Math.min(100, base + (done * span) / total) : base;
                downloadPercent = Math.max(downloadPercent, pct);
            });
        }
        downloadPercent = 100;
    }

    private interface Progress {
        void onProgress(long done, long total);
    }

    private static void downloadFile(String url, File target, long minBytes, Progress progress)
            throws IOException {
        File part = new File(target.getPath() + ".part");
        HttpURLConnection conn = openFollowingRedirects(url);
        try {
            int code = conn.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) {
                throw new IOException("HTTP " + code + " " + url);
            }
            long total = conn.getContentLengthLong();
            long done = 0L;
            long lastReport = 0L;
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(part)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    done += n;
                    if (done - lastReport > 512 * 1024) {
                        lastReport = done;
                        progress.onProgress(done, total);
                    }
                }
            }
            if (done < minBytes || (total > 0 && done != total)) {
                throw new IOException("Eksik indirme " + target.getName() + " (" + done + "/" + total + ")");
            }
            if (!part.renameTo(target)) {
                throw new IOException("Dosya taşınamadı: " + target);
            }
            Log.i(TAG, "Downloaded " + target.getName() + " bytes=" + done);
        } finally {
            conn.disconnect();
            if (part.exists() && !target.exists()) {
                //noinspection ResultOfMethodCallIgnored
                part.delete();
            }
        }
    }

    private static HttpURLConnection openFollowingRedirects(String startUrl) throws IOException {
        URL url = new URL(startUrl);
        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", "Sovra-Android");
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) {
                    throw new IOException("Yönlendirme adresi yok: " + url);
                }
                url = new URL(url, location);
                continue;
            }
            return conn;
        }
        throw new IOException("Çok fazla yönlendirme: " + startUrl);
    }

    private static SovraLocalStt load(File dir) throws IOException {
        String tokensPath = new File(dir, "tokens.txt").getAbsolutePath();

        OnlineTransducerModelConfig transducer = new OnlineTransducerModelConfig();
        transducer.setEncoder(new File(dir, "encoder.int8.onnx").getAbsolutePath());
        transducer.setDecoder(new File(dir, "decoder.int8.onnx").getAbsolutePath());
        transducer.setJoiner(new File(dir, "joiner.int8.onnx").getAbsolutePath());

        OnlineModelConfig model = new OnlineModelConfig();
        model.setTransducer(transducer);
        model.setTokens(tokensPath);
        model.setNumThreads(recommendedThreads());
        model.setDebug(false);
        model.setProvider("cpu");

        OnlineRecognizerConfig config = new OnlineRecognizerConfig();
        config.setFeatConfig(new FeatureConfig(SAMPLE_RATE, 80, 0.0f));
        config.setModelConfig(model);
        config.setEndpointConfig(new EndpointConfig(
                new EndpointRule(false, 2.4f, 0.0f),
                new EndpointRule(true, 0.8f, 0.0f),
                new EndpointRule(false, 0.0f, 20.0f)));
        config.setEnableEndpoint(true);
        config.setDecodingMethod("modified_beam_search");
        config.setMaxActivePaths(4);
        config.setHotwordsScore(1.8f);

        OnlineRecognizer recognizer = new OnlineRecognizer(null, config);
        String hotwords = encodeHotwords(loadTokens(new File(tokensPath)), BASE_HOTWORDS);
        return new SovraLocalStt(recognizer, hotwords, dir);
    }

    static int recommendedThreads() {
        int cores = Runtime.getRuntime().availableProcessors();
        return cores >= 6 ? 2 : 1;
    }

    static Map<String, Integer> loadTokens(File tokensFile) throws IOException {
        Map<String, Integer> map = new HashMap<>();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(new FileInputStream(tokensFile), StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String[] parts = line.trim().split("\\s+");
                if (parts.length >= 2) {
                    try {
                        map.put(parts[0], Integer.parseInt(parts[1]));
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
        }
        return map;
    }

    /** Mac daemon'daki {@code _encode_hotwords} ile aynı BPE parça kodlaması (en uzun önek eşleşmesi). */
    static String encodeHotwords(Map<String, Integer> tokens, String[] phrases) {
        LinkedHashSet<String> lines = new LinkedHashSet<>();
        Locale tr = new Locale("tr", "TR");
        for (String phrase : phrases) {
            if (phrase == null) continue;
            String[] words = phrase.trim().split("\\s+");
            List<String> pieces = new ArrayList<>();
            boolean ok = true;
            for (String word : words) {
                if (word.isEmpty()) continue;
                String lower = word.toLowerCase(tr);
                String upper = word.toUpperCase(tr);
                String direct = null;
                for (String cand : new String[] {"▁" + word, "▁" + lower, "▁" + upper}) {
                    if (tokens.containsKey(cand)) {
                        direct = cand;
                        break;
                    }
                }
                if (direct != null) {
                    pieces.add(direct);
                    continue;
                }
                String rem = "▁" + lower;
                while (!rem.isEmpty()) {
                    String found = null;
                    for (int len = Math.min(rem.length(), 16); len > 0; len--) {
                        String sub = rem.substring(0, len);
                        if (tokens.containsKey(sub)) {
                            found = sub;
                            break;
                        }
                    }
                    if (found == null) {
                        ok = false;
                        break;
                    }
                    pieces.add(found);
                    rem = rem.substring(found.length());
                }
                if (!ok) break;
            }
            if (ok && !pieces.isEmpty()) lines.add(String.join(" ", pieces));
        }
        return String.join("\n", lines);
    }

    /** Geliştirici tanılaması: harici uygulama klasöründeki debug/*.wav dosyalarını sırayla işler. */
    static void runDebugWavFilesAsync(Context context) {
        File external = context.getExternalFilesDir("debug");
        File[] wavs = external == null ? null : external.listFiles((dir, name) -> name.endsWith(".wav"));
        if (wavs == null || wavs.length == 0) return;
        if (!DEBUG_RUNNING.compareAndSet(false, true)) return;
        final Context app = context.getApplicationContext();
        Thread t = new Thread(() -> {
            for (int attempt = 0; attempt < 60 && getIfReady() == null; attempt++) {
                ensurePrepared(app);
                try {
                    Thread.sleep(1_000L);
                } catch (InterruptedException ignored) {
                    return;
                }
            }
            java.util.Arrays.sort(wavs);
            for (File wav : wavs) {
                Log.i(TAG, "debug file=" + wav.getName());
                debugTranscribeWav(app, wav.getAbsolutePath());
                //noinspection ResultOfMethodCallIgnored
                wav.renameTo(new File(wav.getPath() + ".done"));
            }
            DEBUG_RUNNING.set(false);
        }, "sovra-local-stt-debug");
        t.setDaemon(true);
        t.start();
    }

    /**
     * Geliştirici tanılaması: 16 kHz mono PCM16 WAV dosyasını 100 ms bloklarla gerçek zamanlı akış
     * gibi besler; her ara sonucu, ilk uyanma eşleşmesini ve toplam çözümleme süresini loglar.
     */
    static void debugTranscribeWav(Context context, String path) {
        SovraLocalStt engine = ensurePrepared(context);
        if (engine == null || path == null) {
            Log.w(TAG, "debugTranscribeWav: engine not ready or path missing (state=" + state + ")");
            return;
        }
        try (InputStream in = new FileInputStream(path)) {
            byte[] header = new byte[44];
            if (in.read(header) != 44) throw new IOException("WAV başlığı eksik");
            byte[] all = readAll(in);
            int samples = all.length / 2;
            short[] pcm = new short[samples];
            for (int i = 0; i < samples; i++) {
                pcm[i] = (short) ((all[2 * i] & 0xff) | ((all[2 * i + 1] & 0xff) << 8));
            }
            Session session = engine.newSession();
            String last = "";
            boolean woke = false;
            long decodeNs = 0L;
            short[] block = new short[1600];
            for (int off = 0; off < samples; off += 1600) {
                int n = Math.min(1600, samples - off);
                System.arraycopy(pcm, off, block, 0, n);
                long t0 = System.nanoTime();
                session.accept(block, n);
                String text = session.text();
                decodeNs += System.nanoTime() - t0;
                if (!text.equals(last)) {
                    last = text;
                    Log.i(TAG, String.format(Locale.US, "debug t=%.1fs partial=%s", (off + n) / 16000f, text));
                    if (!woke) {
                        WakeWordMatcher.MatchResult m = WakeWordMatcher.matchStreaming(text);
                        if (m.matched) {
                            woke = true;
                            Log.i(TAG, String.format(Locale.US, "debug WAKE at t=%.1fs phrase=%s command=%s",
                                    (off + n) / 16000f, m.matchedPhrase, m.commandText));
                        }
                    }
                }
            }
            long t1 = System.nanoTime();
            String fin = session.finish();
            decodeNs += System.nanoTime() - t1;
            session.release();
            Log.i(TAG, String.format(Locale.US, "debug final audio=%.2fs decodeMs=%d rtf=%.3f woke=%b text=%s",
                    samples / 16000f, decodeNs / 1_000_000L, (decodeNs / 1e9) / (samples / 16000.0), woke, fin));
        } catch (Throwable error) {
            Log.w(TAG, "debugTranscribeWav failed: " + error);
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        return out.toByteArray();
    }

    /** Yeni bir akış oturumu açar ("Hey Sovra" sıcak sözcük takviyesiyle). */
    public Session newSession() {
        return new Session(recognizer.createStream(hotwords));
    }

    public File getModelDir() {
        return modelDir;
    }

    /** Tek bir konuşma akışı: 100 ms PCM16 blokları beslenir, metin her blokta anında okunur. */
    public final class Session {
        private final OnlineStream stream;
        private float peak = 0f;
        private float[] scratch = new float[0];
        private boolean released = false;
        private boolean finished = false;

        private Session(OnlineStream stream) {
            this.stream = stream;
        }

        /** PCM16 bloğu besler ve hazır olan tüm çerçeveleri hemen çözer. */
        public void accept(short[] pcm, int count) {
            if (released || finished || pcm == null || count <= 0) return;
            int n = Math.min(count, pcm.length);
            if (scratch.length != n) scratch = new float[n];
            float blockPeak = 0f;
            for (int i = 0; i < n; i++) {
                float v = pcm[i] / 32768f;
                scratch[i] = v;
                float a = Math.abs(v);
                if (a > blockPeak) blockPeak = a;
            }
            if (blockPeak > peak) peak = blockPeak;
            // Kısık/uzak sesle konuşulduğunda çözümleme düşmesin diye Mac daemon'ındaki yumuşak kazanç.
            float gain = (peak > 0.001f && peak < 0.25f) ? Math.min(6f, 0.55f / peak) : 1f;
            if (gain != 1f) {
                for (int i = 0; i < n; i++) {
                    float v = scratch[i] * gain;
                    scratch[i] = v > 1f ? 1f : (v < -1f ? -1f : v);
                }
            }
            stream.acceptWaveform(scratch, SAMPLE_RATE);
            decodeReady();
        }

        private void decodeReady() {
            while (recognizer.isReady(stream)) {
                recognizer.decode(stream);
            }
        }

        /** O ana kadar tanınan metin (ara sonuç). */
        public String text() {
            if (released) return "";
            OnlineRecognizerResult result = recognizer.getResult(stream);
            String text = result == null ? "" : result.getText();
            return text == null ? "" : text.trim();
        }

        public boolean isEndpoint() {
            return !released && !finished && recognizer.isEndpoint(stream);
        }

        /** Kuyrukta kalan sesleri kısa sessizlikle boşaltıp kesin metni döndürür. */
        public String finish() {
            if (released) return "";
            if (!finished) {
                finished = true;
                stream.acceptWaveform(new float[(int) (SAMPLE_RATE * TAIL_FLUSH_SECONDS)], SAMPLE_RATE);
                stream.inputFinished();
                decodeReady();
            }
            return text();
        }

        public void release() {
            if (released) return;
            released = true;
            try {
                stream.release();
            } catch (Throwable ignored) {
            }
        }
    }
}
