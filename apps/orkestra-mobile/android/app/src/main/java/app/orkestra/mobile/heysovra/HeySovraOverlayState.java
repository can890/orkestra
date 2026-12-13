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
    public static final long AUDIO_LEVEL_THROTTLE_MS = 60L;
    public static final float AUDIO_LEVEL_MIN_DELTA = 0.03f;

    private final List<MessageItem> messages = new ArrayList<>();
    private final List<HeySovraContextCapture.Attachment> attachments = new ArrayList<>();
    private HeySovraHostRpc.PendingConfirmation pendingConfirmation = null;
    private final List<HeySovraHostRpc.PendingPermission> pendingPermissions = new ArrayList<>();
    private Phase phase = Phase.IDLE;
    private String errorMessage = "";
    private String hostName = "";
    private String livePartialTranscript = "";
    private String streamingReplyTurnId = "";
    private String streamingReplyText = "";
    private boolean visible = false;
    private float audioLevel = 0f;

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

    public synchronized String getHostName() {
        return hostName;
    }

    public synchronized void setHostName(String hostName) {
        String clean = hostName == null ? "" : hostName.trim();
        if (clean.endsWith(".local")) {
            clean = clean.substring(0, clean.length() - ".local".length());
        }
        this.hostName = clean;
    }

    public synchronized float getAudioLevel() {
        return audioLevel;
    }

    public synchronized void setAudioLevel(float level) {
        this.audioLevel = clampAudioLevel(level);
    }

    public static float clampAudioLevel(float level) {
        if (Float.isNaN(level) || Float.isInfinite(level) || level <= 0f) return 0f;
        return Math.min(1f, level);
    }

    /** Canlı mikrofon nabız halkası için kısma (throttle) denetimi (JUnit test edilebilir). */
    public static boolean shouldEmitAudioLevel(
            long nowMs, long lastEmitMs, float prevLevel, float nextLevel) {
        float clampedPrev = clampAudioLevel(prevLevel);
        float clampedNext = clampAudioLevel(nextLevel);
        if (clampedNext == 0f && clampedPrev > 0f) return true;
        if (nowMs - lastEmitMs < AUDIO_LEVEL_THROTTLE_MS) return false;
        return Math.abs(clampedNext - clampedPrev) >= AUDIO_LEVEL_MIN_DELTA || clampedNext > 0.05f;
    }

    public synchronized void setPhase(Phase nextPhase, String errorMessage) {
        this.phase = nextPhase == null ? Phase.IDLE : nextPhase;
        this.errorMessage = errorMessage == null ? "" : errorMessage.trim();
        if (this.phase != Phase.LISTENING) {
            this.audioLevel = 0f;
        }
        // Düşünürken söylenen cümle ekranda kalır; kesin metin gelince (kullanıcı mesajı) yerini alır.
        if (this.phase != Phase.LISTENING && this.phase != Phase.THINKING) {
            this.livePartialTranscript = "";
        }
        if (this.phase == Phase.ERROR) {
            this.streamingReplyTurnId = "";
            this.streamingReplyText = "";
        }
    }

    public synchronized String getLivePartialTranscript() {
        return livePartialTranscript;
    }

    public synchronized void setLivePartialTranscript(String partial) {
        this.livePartialTranscript = partial == null ? "" : partial.trim();
    }

    public synchronized String getStreamingReplyTurnId() {
        return streamingReplyTurnId;
    }

    public synchronized String getStreamingReplyText() {
        return streamingReplyText;
    }

    public synchronized boolean hasStreamingReply() {
        return !streamingReplyText.isEmpty();
    }

    public synchronized void setStreamingReplyDelta(String turnId, String text) {
        String cleanText = text == null ? "" : text.trim();
        if (cleanText.isEmpty()) return;
        this.streamingReplyTurnId = turnId == null ? "" : turnId.trim();
        this.streamingReplyText = cleanText;
    }

    public synchronized void clearStreamingReply() {
        this.streamingReplyTurnId = "";
        this.streamingReplyText = "";
    }

    public synchronized void clear() {
        messages.clear();
        attachments.clear();
        pendingConfirmation = null;
        pendingPermissions.clear();
        errorMessage = "";
        livePartialTranscript = "";
        streamingReplyTurnId = "";
        streamingReplyText = "";
        phase = Phase.IDLE;
        audioLevel = 0f;
    }

    public synchronized void addOrReplaceAttachment(HeySovraContextCapture.Attachment attachment) {
        if (attachment == null) return;
        for (int i = attachments.size() - 1; i >= 0; i--) {
            if (attachment.kind.equals(attachments.get(i).kind)) {
                attachments.remove(i);
            }
        }
        attachments.add(attachment);
    }

    public synchronized void removeAttachment(String kind) {
        if (kind == null) return;
        for (int i = attachments.size() - 1; i >= 0; i--) {
            if (kind.equals(attachments.get(i).kind)) {
                attachments.remove(i);
            }
        }
    }

    public synchronized List<HeySovraContextCapture.Attachment> takeAttachments() {
        if (attachments.isEmpty()) return Collections.emptyList();
        List<HeySovraContextCapture.Attachment> copy = new ArrayList<>(attachments);
        attachments.clear();
        return copy;
    }

    public synchronized List<HeySovraContextCapture.Attachment> snapshotAttachments() {
        return Collections.unmodifiableList(new ArrayList<>(attachments));
    }

    public synchronized boolean hasAttachments() {
        return !attachments.isEmpty();
    }

    public synchronized void setApprovalState(
            HeySovraHostRpc.PendingConfirmation confirmation,
            List<HeySovraHostRpc.PendingPermission> permissions) {
        this.pendingConfirmation = confirmation;
        this.pendingPermissions.clear();
        if (permissions != null) {
            this.pendingPermissions.addAll(permissions);
        }
    }

    public synchronized HeySovraHostRpc.PendingConfirmation getPendingConfirmation() {
        return pendingConfirmation;
    }

    public synchronized List<HeySovraHostRpc.PendingPermission> snapshotPendingPermissions() {
        return Collections.unmodifiableList(new ArrayList<>(pendingPermissions));
    }

    public synchronized boolean hasPendingApprovals() {
        return pendingConfirmation != null || !pendingPermissions.isEmpty();
    }

    public synchronized void appendUserMessage(String text) {
        String clean = text == null ? "" : text.trim();
        livePartialTranscript = "";
        streamingReplyTurnId = "";
        streamingReplyText = "";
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
        streamingReplyTurnId = "";
        streamingReplyText = "";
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

    /** 3 parametreli geriye dönük uyumlu yardımcı (cihaz kilidi açık varsayılır). */
    public static boolean shouldShowSystemOverlay(
            boolean hasOverlayPermission,
            boolean screenInteractive,
            boolean appInForeground) {
        return shouldShowSystemOverlay(hasOverlayPermission, screenInteractive, appInForeground, false);
    }

    /** Kilit ekranında etkileşimli kayan metin paneli asla gösterilmez (`!deviceLocked`). */
    public static boolean shouldShowSystemOverlay(
            boolean hasOverlayPermission,
            boolean screenInteractive,
            boolean appInForeground,
            boolean deviceLocked) {
        return hasOverlayPermission && screenInteractive && !appInForeground && !deviceLocked;
    }

    public static boolean shouldDismissOnOutsideTouch(Phase currentPhase) {
        return shouldDismissOnOutsideTouch(currentPhase, false);
    }

    public static boolean shouldDismissOnOutsideTouch(Phase currentPhase, boolean hasPendingApprovals) {
        if (hasPendingApprovals) return false;
        return currentPhase == Phase.IDLE || currentPhase == Phase.ERROR;
    }

    /** Pasif aşamalarda pencere odak çalmamalı (`FLAG_NOT_FOCUSABLE`). */
    public static boolean shouldBeFocusable(boolean userComposing) {
        return userComposing;
    }

    /**
     * Henüz mesaj, canlı yanıt akışı, ek veya bekleyen onay yoksa ve kullanıcı yazma/genişletme
     * moduna geçmediyse pencere ince kompakt Siri cam kapsülü olarak gösterilir.
     */
    public static boolean shouldUseCompactCapsule(
            int messageCount,
            boolean hasStreamingReply,
            boolean hasAttachments,
            boolean hasPendingApprovals,
            boolean expandedByUser,
            Phase phase) {
        if (expandedByUser) return false;
        if (messageCount > 0 || hasStreamingReply || hasAttachments || hasPendingApprovals) {
            return false;
        }
        return phase != Phase.ERROR;
    }

    public synchronized boolean isCompactCapsulePreferred(boolean expandedByUser) {
        return shouldUseCompactCapsule(
                messages.size(),
                hasStreamingReply(),
                hasAttachments(),
                hasPendingApprovals(),
                expandedByUser,
                phase);
    }
}
