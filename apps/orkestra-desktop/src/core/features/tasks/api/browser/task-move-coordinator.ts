import { toast } from '@orkestra/ui/react/primitives';
import { when } from 'mobx';
import { getBoardStore } from '@core/features/board/contributions/app-stores';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { getProjectManagerStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { getTaskManagerStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import type { TaskMovedEvent } from '@core/features/tasks/api/wire-contract';
import { taskSubject } from '@core/features/tasks/contributions/subject';
import { taskViewDef } from '@core/features/tasks/contributions/views';
import { getSidebarStore } from '@core/features/workbench/contributions/browser/app-stores';
import { log } from '@core/primitives/logging/browser/logger';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';

type MovingEntry = {
  fromProjectId: string;
  toProjectId: string;
  timer: ReturnType<typeof setTimeout>;
};

const MOVING_GUARD_TIMEOUT_MS = 15_000;
const TARGET_READY_TIMEOUT_MS = 10_000;

const movingTasks = new Map<string, MovingEntry>();

export function markTaskMoving(taskId: string, fromProjectId: string, toProjectId: string): void {
  const existing = movingTasks.get(taskId);
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    const current = movingTasks.get(taskId);
    if (current?.timer === timer) movingTasks.delete(taskId);
  }, MOVING_GUARD_TIMEOUT_MS);
  movingTasks.set(taskId, { fromProjectId, toProjectId, timer });
}

export function isTaskMovingFrom(taskId: string, projectId: string): boolean {
  return movingTasks.get(taskId)?.fromProjectId === projectId;
}

export function clearTaskMoving(taskId: string): void {
  const existing = movingTasks.get(taskId);
  if (!existing) return;
  clearTimeout(existing.timer);
  movingTasks.delete(taskId);
}

/**
 * Ana süreçten gelen `task-moved` olayını arayüzde kesintisiz biçimde uygular:
 * - Kaynak projeden görev düşerken kullanıcının açık sohbetten atılmasını engeller.
 * - Hedef proje ve görev listesi hazır olunca sohbet depolarını, Pano karosunu, gezinmeyi ve
 *   sol kenar çubuğunu hedef projeye geçirir.
 */
export async function handleTaskMovedEvent(event: TaskMovedEvent): Promise<void> {
  const { taskId, fromProjectId, toProjectId, toProjectName, createdProject } = event;
  markTaskMoving(taskId, fromProjectId, toProjectId);

  try {
    // 1. Hedef projenin proje listesinde görünüp bağlamının hazırlanmasını bekle.
    const projectManager = getProjectManagerStore();
    await when(() => projectManager.projects.has(toProjectId), {
      timeout: TARGET_READY_TIMEOUT_MS,
    }).catch(() => undefined);
    const targetProjectStore = projectManager.projects.get(toProjectId);
    if (targetProjectStore?.data && targetProjectStore.context === null) {
      void projectManager.hydrateProjectContext(toProjectId);
    }
    await when(
      () => projectManager.projects.get(toProjectId)?.context?.kind === 'available',
      { timeout: TARGET_READY_TIMEOUT_MS }
    ).catch(() => undefined);

    // 2. Hedef projenin görev listesini yükle ve taşınan görevin hedef depoda görünmesini bekle.
    const targetTaskManager = getTaskManagerStore(toProjectId);
    if (targetTaskManager) {
      void targetTaskManager.loadTasks();
      await when(() => targetTaskManager.tasks.has(taskId), {
        timeout: TARGET_READY_TIMEOUT_MS,
      }).catch(() => undefined);
    }

    // 3. Canlı sohbet depolarını kesmeden hedef projeye yeniden bağla.
    conversationRegistry.rebindProject(taskId, toProjectId);

    // 4. Pano karosu ve gezinme geçmişi/aktif görünümü hedef projeye güncelle.
    getBoardStore().rebindTaskProject(taskId, toProjectId);
    getNavigation().rebindSubject(
      taskSubject({ taskId }),
      taskViewDef({ projectId: toProjectId, taskId })
    );

    // 5. Sol kenar çubuğunda hedef projeyi kalıcı olarak aç, taşınan sohbeti göster ve proje başlığını görünür alana kaydır.
    const sidebar = getSidebarStore();
    sidebar.expandProject(toProjectId);
    sidebar.revealTask(toProjectId, taskId);
    sidebar.requestScrollToProject(toProjectId);

    // 6. Kaynak projedeki eski görev örneğini gezinmeyi bozmadan temizle.
    clearTaskMoving(taskId);
    getTaskManagerStore(fromProjectId)?.detachMovedTask(taskId);

    toast.success(
      createdProject
        ? `"${toProjectName}" projesi oluşturuldu`
        : `Sohbet "${toProjectName}" projesine taşındı`,
      {
        description: createdProject ? 'Sohbet otomatik olarak yeni projeye taşındı.' : undefined,
      }
    );
  } catch (error) {
    clearTaskMoving(taskId);
    log.warn('Taşınan sohbet arayüze uygulanırken hata oluştu', {
      taskId,
      fromProjectId,
      toProjectId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
