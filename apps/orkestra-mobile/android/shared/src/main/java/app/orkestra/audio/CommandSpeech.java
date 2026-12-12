package app.orkestra.audio;

import java.util.ArrayDeque;
import java.util.Arrays;

/** Telefon ve saatte 100 ms'lik mikrofon bloklarını aynı kurallarla işler. */
public final class CommandSpeech {
    public static final int END_BLOCKS = 22;
    public static final int MAX_BLOCKS = 300;
    private static final int PRE_ROLL = 4;

    public interface Sink {
        void accept(short[] pcm, int length);
    }

    private final ArrayDeque<short[]> pending = new ArrayDeque<>();
    private final double startLevel;
    private double peak;
    private int quiet;
    private int elapsed;
    private int firstHit = -10;
    private boolean started;

    public CommandSpeech(double threshold, double wakePeak, boolean continuing) {
        // Uyandırmadan sonra uzaktaki TV, düşük ortam eşiğini tek başına aşabilir.
        startLevel = Math.max(threshold, Math.min(1400.0, wakePeak * 0.20));
        started = continuing;
    }

    public boolean started() { return started; }
    public boolean finished() { return quiet >= END_BLOCKS || elapsed >= MAX_BLOCKS; }
    public int quietBlocks() { return quiet; }

    public void feed(short[] samples, int n, double rms, Sink sink) {
        elapsed++;
        double keep = Math.max(startLevel * 0.68, Math.min(1400.0, peak * 0.18));
        boolean near = rms >= (started ? keep : startLevel);
        if (!started && near && elapsed - firstHit > 2) {
            // Bildirim tonu gibi tek bir darbe dinlemeyi başlatmasın.
            firstHit = elapsed;
            near = false;
        }
        if (near) {
            started = true;
            quiet = 0;
            peak = Math.max(peak * 0.96, rms);
            while (!pending.isEmpty()) {
                short[] prior = pending.removeFirst();
                sink.accept(prior, prior.length);
            }
            sink.accept(samples, n);
            return;
        }

        if (started && ++quiet <= 4) {
            // Son hece sönümlenirken sesi kesme.
            sink.accept(samples, n);
            return;
        }
        if (pending.size() == (started ? 2 : PRE_ROLL)) {
            short[] prior = pending.removeFirst();
            if (started) {
                Arrays.fill(prior, (short) 0);
                sink.accept(prior, prior.length);
            }
        }
        pending.addLast(Arrays.copyOf(samples, n));
    }
}
