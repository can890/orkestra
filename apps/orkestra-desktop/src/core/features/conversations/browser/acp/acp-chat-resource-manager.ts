import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { getProjectHostAccess } from '@core/features/projects/api/browser/stores/project-selectors';
import { AcpChatStore } from './acp-chat-store';

// Sekmeler ve projeler arası gezinirken son sohbetleri 30 sn sıcak tut; en fazla 6 boşta depo sakla.
const GRACE_MS = 30_000;
const MAX_DETACHED_STORES = 6;

type Entry = {
  store: AcpChatStore;
  refCount: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
};

type DetachedRecord = {
  manager: AcpChatResourceManager;
  conversationId: string;
  entry: Entry;
};

const _detachedQueue = new Map<Entry, DetachedRecord>();

function isStoreWorking(store: AcpChatStore): boolean {
  try {
    return Boolean(store.affordances?.isWorking);
  } catch {
    return false;
  }
}

function evictOverflowDetached(): void {
  const inactiveCandidates: DetachedRecord[] = [];
  for (const [entry, record] of [..._detachedQueue.entries()]) {
    if (entry.refCount > 0) {
      _detachedQueue.delete(entry);
      continue;
    }
    if (!isStoreWorking(entry.store)) {
      inactiveCandidates.push(record);
    }
  }
  const overflow = inactiveCandidates.length - MAX_DETACHED_STORES;
  for (let i = 0; i < overflow; i += 1) {
    const record = inactiveCandidates[i]!;
    record.manager.disposeDetachedEntry(record.conversationId, record.entry);
  }
}

/**
 * Per-task ref-counted manager for AcpChatStore instances.
 *
 * Replaces acpChatRegistry for tab-lifecycle purposes.
 * Each distinct conversationId is ref-counted; the store is disposed
 * after GRACE_MS once the last retain is released, or earlier when more
 * than MAX_DETACHED_STORES inactive stores are waiting across managers.
 */
export class AcpChatResourceManager {
  private readonly _entries = new Map<string, Entry>();

  constructor(
    private projectId: string,
    private readonly taskId: string
  ) {}

  rebindProject(nextProjectId: string): void {
    if (this.projectId === nextProjectId) return;
    this.projectId = nextProjectId;
    const hostAccess = getProjectHostAccess(nextProjectId);
    for (const entry of this._entries.values()) {
      entry.store.rebindProject(nextProjectId, hostAccess);
    }
  }

  acquire(conversationId: string): AcpChatStore {
    let entry = this._entries.get(conversationId);
    if (entry) {
      entry.refCount++;
      if (entry.graceTimer !== null) {
        clearTimeout(entry.graceTimer);
        entry.graceTimer = null;
      }
      _detachedQueue.delete(entry);
      return entry.store;
    }
    const store = new AcpChatStore(
      conversationId,
      this.projectId,
      this.taskId,
      getProjectHostAccess(this.projectId)
    );
    entry = { store, refCount: 1, graceTimer: null };
    this._entries.set(conversationId, entry);
    return store;
  }

  get(conversationId: string): AcpChatStore | undefined {
    return this._entries.get(conversationId)?.store;
  }

  release(conversationId: string): void {
    const entry = this._entries.get(conversationId);
    if (!entry) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0) return;

    // A later return from the terminal must replay its newly added messages.
    if (
      conversationRegistry.get(this.taskId)?.conversations.get(conversationId)?.data.type === 'pty'
    ) {
      this.disposeDetachedEntry(conversationId, entry);
      return;
    }

    // Schedule disposal after grace period and enforce the global detached cap.
    if (entry.graceTimer !== null) clearTimeout(entry.graceTimer);
    const checkDetached = () => {
      const e = this._entries.get(conversationId);
      if (e !== entry || e.refCount > 0) return;
      if (isStoreWorking(e.store)) {
        e.graceTimer = setTimeout(checkDetached, GRACE_MS);
        return;
      }
      this.disposeDetachedEntry(conversationId, e);
    };
    entry.graceTimer = setTimeout(checkDetached, GRACE_MS);
    _detachedQueue.delete(entry);
    _detachedQueue.set(entry, { manager: this, conversationId, entry });
    evictOverflowDetached();
  }

  disposeDetachedEntry(conversationId: string, entry: Entry): void {
    if (entry.graceTimer !== null) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    _detachedQueue.delete(entry);
    if (this._entries.get(conversationId) === entry) {
      this._entries.delete(conversationId);
      entry.store.dispose();
    }
  }

  dispose(): void {
    for (const [, entry] of this._entries) {
      if (entry.graceTimer !== null) {
        clearTimeout(entry.graceTimer);
        entry.graceTimer = null;
      }
      _detachedQueue.delete(entry);
      entry.store.dispose();
    }
    this._entries.clear();
  }
}

const _registry = new Map<string, AcpChatResourceManager>();

export function getAcpChatResourceManager(
  taskId: string,
  projectId: string
): AcpChatResourceManager {
  const existing = _registry.get(taskId);
  if (existing) return existing;
  const manager = new AcpChatResourceManager(projectId, taskId);
  _registry.set(taskId, manager);
  return manager;
}

export function releaseAcpChatResourceManager(taskId: string): void {
  const manager = _registry.get(taskId);
  if (!manager) return;
  manager.dispose();
  _registry.delete(taskId);
}

export function rebindAcpChatResourceManagerProject(taskId: string, projectId: string): void {
  _registry.get(taskId)?.rebindProject(projectId);
}

conversationRegistry.onRebindProject((taskId, projectId) => {
  rebindAcpChatResourceManagerProject(taskId, projectId);
});
