import type { SerializedHostRef } from '@orkestra/core/primitives/host/api';
import { ConversationManagerStore } from '@core/features/conversations/api/browser/conversation-manager';
import { getProjectHostAccess } from '@core/features/projects/api/browser/stores/project-selectors';
import type { Conversation } from '@core/primitives/conversations/api';

export class ConversationRegistry {
  private readonly entries = new Map<string, ConversationManagerStore>();
  private readonly rebindListeners = new Set<(taskId: string, nextProjectId: string) => void>();

  onRebindProject(listener: (taskId: string, nextProjectId: string) => void): () => void {
    this.rebindListeners.add(listener);
    return () => {
      this.rebindListeners.delete(listener);
    };
  }

  acquire(
    taskId: string,
    projectId: string,
    sessionHost: () => SerializedHostRef,
    preloaded?: Conversation[]
  ): ConversationManagerStore {
    const existing = this.entries.get(taskId);
    if (existing) return existing;
    const store = new ConversationManagerStore(
      projectId,
      taskId,
      preloaded,
      sessionHost,
      getProjectHostAccess(projectId)
    );
    this.entries.set(taskId, store);
    return store;
  }

  get(taskId: string): ConversationManagerStore | undefined {
    return this.entries.get(taskId);
  }

  rebindProject(taskId: string, nextProjectId: string): void {
    const store = this.entries.get(taskId);
    if (store && store.projectId !== nextProjectId) {
      store.rebindProject(nextProjectId, getProjectHostAccess(nextProjectId));
    }
    for (const listener of this.rebindListeners) {
      listener(taskId, nextProjectId);
    }
  }

  release(taskId: string, expectedProjectId?: string): void {
    const store = this.entries.get(taskId);
    if (!store) return;
    if (expectedProjectId !== undefined && store.projectId !== expectedProjectId) return;
    store.dispose();
    this.entries.delete(taskId);
  }
}

export const conversationRegistry = new ConversationRegistry();
