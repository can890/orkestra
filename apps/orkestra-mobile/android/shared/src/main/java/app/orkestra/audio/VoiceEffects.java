package app.orkestra.audio;

import android.media.AudioRecord;
import android.media.audiofx.AudioEffect;
import android.media.audiofx.NoiseSuppressor;
import android.media.audiofx.AutomaticGainControl;

/** Donanım desteklemiyorsa kayıt yazılımdaki ortam süzgeciyle devam eder. */
public final class VoiceEffects {
    private NoiseSuppressor noise;
    private AutomaticGainControl gain;

    public VoiceEffects(AudioRecord recorder) {
        int id = recorder.getAudioSessionId();
        if (id <= 0) return;
        try {
            if (NoiseSuppressor.isAvailable()) noise = NoiseSuppressor.create(id);
            if (noise != null) noise.setEnabled(true);
        } catch (RuntimeException ignored) {}
        try {
            if (AutomaticGainControl.isAvailable()) gain = AutomaticGainControl.create(id);
            if (gain != null) gain.setEnabled(false);
        } catch (RuntimeException ignored) {}
    }

    public void release() {
        releaseEffect(noise);
        releaseEffect(gain);
    }

    private static void releaseEffect(AudioEffect effect) {
        if (effect == null) return;
        try {
            effect.release();
        } catch (RuntimeException ignored) {}
    }
}
