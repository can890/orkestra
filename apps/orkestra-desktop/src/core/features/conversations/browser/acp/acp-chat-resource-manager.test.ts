import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpChatResourceManager } from './acp-chat-resource-manager';
const state = vi.hoisted(() => ({
  type: 'acp' as 'pty' | 'acp',
  workingIds: new Set<string>(),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: () => ({ conversations: new Map([['c1', { data: { type: state.type } }]]) }),
    onRebindProject: vi.fn(),
  },
}));
vi.mock('./acp-chat-store', () => ({
  AcpChatStore: class {
    dispose = vi.fn();
    constructor(readonly conversationId: string) {}
    get affordances() {
      return { isWorking: state.workingIds.has(this.conversationId) };
    }
  },
}));
afterEach(() => {
  state.type = 'acp';
  state.workingIds.clear();
  vi.useRealTimers();
});
describe('ACP view handoff resource lifetime', () => {
  it('creates a new store for immediate return from terminal, while preserving normal tab grace', () => {
    vi.useFakeTimers();
    const manager = new AcpChatResourceManager('p1', 't1');
    const original = manager.acquire('c1');
    manager.release('c1');
    expect(manager.acquire('c1')).toBe(original);
    state.type = 'pty';
    manager.release('c1');
    expect(original.dispose).toHaveBeenCalledOnce();
    state.type = 'acp';
    const replay = manager.acquire('c1');
    expect(replay).not.toBe(original);
    vi.advanceTimersByTime(5_000);
    expect(manager.get('c1')).toBe(replay);
    expect(replay.dispose).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('evicts the oldest inactive detached stores beyond the global cap of 6 without evicting working or active stores', () => {
    vi.useFakeTimers();
    const m1 = new AcpChatResourceManager('p1', 't1');
    const m2 = new AcpChatResourceManager('p2', 't2');

    // Working detached store must never be evicted early.
    state.workingIds.add('w1');
    const workingStore = m1.acquire('w1');
    m1.release('w1');

    // Active (refCount > 0) store must never be evicted.
    const activeStore = m1.acquire('a1');

    // 7 inactive detached stores across two managers -> oldest ('d1') evicted immediately.
    const detached: ReturnType<AcpChatResourceManager['acquire']>[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const mgr = i <= 4 ? m1 : m2;
      const store = mgr.acquire(`d${i}`);
      mgr.release(`d${i}`);
      detached.push(store);
    }

    expect(detached[0]!.dispose).toHaveBeenCalledOnce();
    expect(m1.get('d1')).toBeUndefined();
    for (let i = 1; i < 7; i += 1) {
      expect(detached[i]!.dispose).not.toHaveBeenCalled();
    }
    expect(workingStore.dispose).not.toHaveBeenCalled();
    expect(activeStore.dispose).not.toHaveBeenCalled();

    vi.advanceTimersByTime(29_999);
    expect(detached[1]!.dispose).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(workingStore.dispose).not.toHaveBeenCalled();
    state.workingIds.clear();
    vi.advanceTimersByTime(30_000);
    expect(workingStore.dispose).toHaveBeenCalledOnce();
    for (let i = 1; i < 7; i += 1) {
      expect(detached[i]!.dispose).toHaveBeenCalledOnce();
    }
    expect(activeStore.dispose).not.toHaveBeenCalled();

    m1.dispose();
    m2.dispose();
  });
});
