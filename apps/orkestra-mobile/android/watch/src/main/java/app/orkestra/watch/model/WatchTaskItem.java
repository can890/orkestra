package app.orkestra.watch.model;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Saatin döner çerçevesiyle (bezel) gezilebilen canlı veya tamamlanmış görev özeti.
 */
public final class WatchTaskItem {
    public final String conversationId;
    public final String taskId;
    public final String projectId;
    public final String projectName;
    public final String taskTitle;
    public final String status; // "running" | "completed" | "error"
    public final long dispatchedAt;
    public final long completedAt;
    public final String summaryPreview;

    public WatchTaskItem(
            String conversationId,
            String taskId,
            String projectId,
            String projectName,
            String taskTitle,
            String status,
            long dispatchedAt,
            long completedAt,
            String summaryPreview) {
        this.conversationId = conversationId == null ? "" : conversationId.trim();
        this.taskId = taskId == null ? "" : taskId.trim();
        this.projectId = projectId == null ? "" : projectId.trim();
        this.projectName = projectName == null || projectName.trim().isEmpty() ? "Proje" : projectName.trim();
        this.taskTitle = taskTitle == null || taskTitle.trim().isEmpty() ? "Görev" : taskTitle.trim();
        this.status = normalizeStatus(status);
        this.dispatchedAt = dispatchedAt;
        this.completedAt = completedAt;
        this.summaryPreview = summaryPreview == null ? "" : summaryPreview.trim();
    }

    private static String normalizeStatus(String raw) {
        if ("completed".equals(raw) || "error".equals(raw)) return raw;
        return "running";
    }

    public boolean isRunning() {
        return "running".equals(status);
    }

    public boolean isError() {
        return "error".equals(status);
    }

    public String statusLabelTr() {
        if ("completed".equals(status)) return "Tamamlandı";
        if ("error".equals(status)) return "Hata";
        return "Çalışıyor";
    }

    public static List<WatchTaskItem> parseList(JSONArray arr) {
        if (arr == null || arr.length() == 0) return Collections.emptyList();
        List<WatchTaskItem> out = new ArrayList<>(arr.length());
        for (int i = 0; i < arr.length(); i++) {
            JSONObject obj = arr.optJSONObject(i);
            if (obj == null) continue;
            String cid = obj.optString("conversationId", "").trim();
            if (cid.isEmpty()) continue;
            out.add(new WatchTaskItem(
                    cid,
                    obj.optString("taskId", ""),
                    obj.optString("projectId", ""),
                    obj.optString("projectName", "Proje"),
                    obj.optString("taskTitle", "Görev"),
                    obj.optString("status", "running"),
                    obj.optLong("dispatchedAt", 0L),
                    obj.optLong("completedAt", 0L),
                    obj.optString("summaryPreview", "")));
        }
        return out;
    }

    public static JSONArray serializeList(List<WatchTaskItem> items) {
        JSONArray arr = new JSONArray();
        if (items == null) return arr;
        for (WatchTaskItem item : items) {
            if (item == null || item.conversationId.isEmpty()) continue;
            try {
                arr.put(new JSONObject()
                        .put("conversationId", item.conversationId)
                        .put("taskId", item.taskId)
                        .put("projectId", item.projectId)
                        .put("projectName", item.projectName)
                        .put("taskTitle", item.taskTitle)
                        .put("status", item.status)
                        .put("dispatchedAt", item.dispatchedAt)
                        .put("completedAt", item.completedAt)
                        .put("summaryPreview", item.summaryPreview));
            } catch (Exception ignored) {
            }
        }
        return arr;
    }
}
