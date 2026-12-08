package app.orkestra.mobile.heysovra;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Kayan "Hey Sovra" alt asistan panelinin saf Java durum makinesi (Android API bağımsız, JUnit ile test edilir).
 */
public final class HeySovraOverlayState {
    public enum Phase {
        LISTENING,
        THINKING,
        SPEAKING,
        IDLE,
        ERROR
    }

    public enum Role {
        USER,
        ASSISTANT
    }

    public static final class MessageItem {
        public final Role role;
        public final String text;
        public final String hostId;
        public final String conversationId;
        public final String projectName;
        public final String taskTitle;

        public MessageItem(
                Role role,
                String text,
                String hostId,
                String conversationId,
                String projectName,
                String taskTitle) {
            this.role = role;
            this.text = text == null ? "" : text.trim();
            this.hostId = hostId == null ? "" : hostId.trim();
            this.conversationId = conversationId == null ? "" : conversationId.trim();
            this.projectName = projectName == null ? "" : projectName.trim();
            this.taskTitle = taskTitle == null ? "" : taskTitle.trim();
        }

        public boolean hasOpenTarget() {
            return !conversationId.isEmpty();
        }
    }

    public static final int MAX_MESSAGES = 16;

    private final List<MessageItem> messages = new ArrayList<>();
    private Phase phase = Phase.IDLE;
    private String errorMessage = "";
    private boolean visible = false;

    public synchronized boolean isVisible() {
        return visible;
    }

    public synchronized void setVisible(boolean visible) {
        this.visible = visible;
    }

    public synchronized Phase getPhase() {
        return phase;
    }

    public synchronized String getErrorMessage() {
        return errorMessage;
    }

    public synchronized void setPhase(Phase nextPhase, String errorMessage) {
        this.phase = nextPhase == null ? Phase.IDLE : nextPhase;
        this.errorMessage = errorMessage == null ? "" : errorMessage.trim();
    }

    public synchronized void clear() {
        messages.clear();
        errorMessage = "";
        phase = Phase.IDLE;
    }

    public synchronized void appendUserMessage(String text) {
        String clean = text == null ? "" : text.trim();
        if (clean.isEmpty()) return;
        if (!messages.isEmpty()) {
            MessageItem last = messages.get(messages.size() - 1);
            if (last.role == Role.USER && clean.equals(last.text)) {
                return;
            }
        }
        appendBounded(new MessageItem(Role.USER, clean, "", "", "", ""));
    }

    public synchronized void appendAssistantMessage(
            String text,
            String hostId,
            String conversationId,
            String projectName,
            String taskTitle) {
        String clean = text == null ? "" : text.trim();
        String cleanConv = conversationId == null ? "" : conversationId.trim();
        if (clean.isEmpty() && cleanConv.isEmpty()) return;
        if (!messages.isEmpty()) {
            MessageItem last = messages.get(messages.size() - 1);
            if (last.role == Role.ASSISTANT
                    && clean.equals(last.text)
                    && cleanConv.equals(last.conversationId)) {
                return;
            }
        }
        appendBounded(new MessageItem(Role.ASSISTANT, clean, hostId, cleanConv, projectName, taskTitle));
    }

    private void appendBounded(MessageItem item) {
        messages.add(item);
        while (messages.size() > MAX_MESSAGES) {
            messages.remove(0);
        }
    }

    public synchronized List<MessageItem> snapshotMessages() {
        return Collections.unmodifiableList(new ArrayList<>(messages));
    }

    public synchronized String statusLabel() {
        switch (phase) {
            case LISTENING:
                return "Dinliyorum…";
            case THINKING:
                return "Düşünüyor…";
            case SPEAKING:
                return "Yanıtlıyor…";
            case ERROR:
                return errorMessage.isEmpty() ? "Sorun oluştu" : errorMessage;
            case IDLE:
            default:
                return "Hazır";
        }
    }

    public static boolean shouldShowSystemOverlay(
            boolean hasOverlayPermission,
            boolean screenInteractive,
            boolean appInForeground) {
        return hasOverlayPermission && screenInteractive && !appInForeground;
    }

    public static boolean shouldDismissOnOutsideTouch(Phase currentPhase) {
        return currentPhase == Phase.IDLE || currentPhase == Phase.ERROR;
    }
}
