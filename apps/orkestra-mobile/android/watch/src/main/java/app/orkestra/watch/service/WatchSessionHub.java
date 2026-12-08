package app.orkestra.watch.service;

import android.os.Handler;
import android.os.Looper;
import app.orkestra.watch.model.WatchTaskItem;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Arka plan `WatchWakeService` ile yuvarlak saat ekranı `WatchMainActivity` arasındaki
 * sıfır gecikmeli canlı durum ve ses seviyesi merkezi.
 */
public final class WatchSessionHub {
    public enum Phase {
        OFF,
        UNPAIRED,
        OFFLINE,
        STANDBY,
        LISTENING,
        FOLLOWUP_LISTEN,
        THINKING,
        SPEAKING,
        TASK_DONE,
        ERROR
    }

    public static final class Snapshot {
        public final Phase phase;
        public final boolean wakeServiceRunning;
        public final boolean connected;
        public final String connectionMode;
        public final String hostName;
        public final String statusLine;
        public final String transcript;
        public final String reply;
        public final String actionBadge;
        public final String targetTaskTitle;
        public final float audioLevel;
        public final List<WatchTaskItem> tasks;

        public Snapshot(
                Phase phase,
                boolean wakeServiceRunning,
                boolean connected,
                String connectionMode,
                String hostName,
                String statusLine,
                String transcript,
                String reply,
                String actionBadge,
                String targetTaskTitle,
                float audioLevel,
                List<WatchTaskItem> tasks) {
            this.phase = phase == null ? Phase.STANDBY : phase;
            this.wakeServiceRunning = wakeServiceRunning;
            this.connected = connected;
            this.connectionMode = connectionMode == null ? "" : connectionMode;
            this.hostName = hostName == null ? "" : hostName;
            this.statusLine = statusLine == null ? "" : statusLine;
            this.transcript = transcript == null ? "" : transcript;
            this.reply = reply == null ? "" : reply;
            this.actionBadge = actionBadge == null ? "" : actionBadge;
            this.targetTaskTitle = targetTaskTitle == null ? "" : targetTaskTitle;
            this.audioLevel = Math.max(0f, Math.min(1f, audioLevel));
            this.tasks = tasks == null ? Collections.emptyList() : tasks;
        }
    }

    public interface Listener {
        void onSnapshotChanged(Snapshot snapshot);
        void onAudioLevelChanged(float level);
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final CopyOnWriteArrayList<Listener> LISTENERS = new CopyOnWriteArrayList<>();

    private static volatile Snapshot current = new Snapshot(
            Phase.STANDBY,
            false,
            false,
            "",
            "",
            "Hey Sovra de veya dokun",
            "",
            "",
            "",
            "",
            0f,
            Collections.emptyList());

    private WatchSessionHub() {}

    public static Snapshot getSnapshot() {
        return current;
    }

    public static void addListener(Listener listener) {
        if (listener == null) return;
        LISTENERS.addIfAbsent(listener);
        Snapshot snap = current;
        MAIN.post(() -> listener.onSnapshotChanged(snap));
    }

    public static void removeListener(Listener listener) {
        if (listener == null) return;
        LISTENERS.remove(listener);
    }

    public static void publishSnapshot(Snapshot next) {
        if (next == null) return;
        current = next;
        MAIN.post(() -> {
            for (Listener l : LISTENERS) {
                try {
                    l.onSnapshotChanged(next);
                } catch (Throwable ignored) {
                }
            }
        });
    }

    public static void publishAudioLevel(float level) {
        float clamped = Math.max(0f, Math.min(1f, level));
        Snapshot prev = current;
        current = new Snapshot(
                prev.phase,
                prev.wakeServiceRunning,
                prev.connected,
                prev.connectionMode,
                prev.hostName,
                prev.statusLine,
                prev.transcript,
                prev.reply,
                prev.actionBadge,
                prev.targetTaskTitle,
                clamped,
                prev.tasks);
        MAIN.post(() -> {
            for (Listener l : LISTENERS) {
                try {
                    l.onAudioLevelChanged(clamped);
                } catch (Throwable ignored) {
                }
            }
        });
    }
}
