import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TabHandle } from './core/tab-provider';
import { createTabRegistry } from './core/tab-provider-registry';
import { PaneStore } from './pane-store';

const panes: PaneStore[] = [];

afterEach(() => {
  for (const pane of panes.splice(0)) pane.dispose();
});

function setup(onBeforeClose?: () => boolean | Promise<boolean>) {
  const resources: Array<{ onClose: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> =
    [];
  const handles: TabHandle[] = [];
  const registry = createTabRegistry([
    {
      kind: 'test',
      resourceKey: (state: { id: string }) => state.id,
      initialize: (_entry, handle: TabHandle) => {
        const resource = { onClose: vi.fn(), dispose: vi.fn() };
        resources.push(resource);
        handles.push(handle);
        return resource;
      },
      onBeforeClose,
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    },
  ]);
  const pane = new PaneStore(registry, { viewId: 'test-view' });
  panes.push(pane);
  pane.open('test', { id: 'first' });
  const tabId = pane.activeTabId;
  if (!tabId) throw new Error('Missing test tab');
  return { pane, resources, handles, tabId };
}

describe('user close lifecycle', () => {
  it('calls onClose once after removing a user-closed tab', () => {
    const { pane, resources, tabId } = setup();
    resources[0].onClose.mockImplementation(() => expect(pane.entries.has(tabId)).toBe(false));
    pane.requestCloseTab(tabId);
    pane.requestCloseTab(tabId);
    expect(resources[0].onClose).toHaveBeenCalledOnce();
    expect(resources[0].dispose).toHaveBeenCalledOnce();
  });

  it('acknowledges tabs explicitly closed through close others', () => {
    const { pane, resources } = setup();
    pane.open('test', { id: 'second' });
    const second = pane.activeTabId;
    if (!second) throw new Error('Missing second tab');
    pane.closeOthers(second);
    expect(resources[0].onClose).toHaveBeenCalledOnce();
    expect(resources[1].onClose).not.toHaveBeenCalled();
  });

  it.each([false, true])('waits for the close veto result: %s', async (proceed) => {
    let confirm: (value: boolean) => void = () => {};
    const confirmation = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const { pane, resources, tabId } = setup(() => confirmation);
    pane.requestCloseTab(tabId);
    expect(resources[0].onClose).not.toHaveBeenCalled();
    expect(resources[0].dispose).not.toHaveBeenCalled();
    confirm(proceed);
    await confirmation;
    expect(resources[0].onClose).toHaveBeenCalledTimes(proceed ? 1 : 0);
    expect(pane.entries.has(tabId)).toBe(!proceed);
  });

  it('does not close or acknowledge a replacement after an older confirmation resolves', async () => {
    let confirm: (value: boolean) => void = () => {};
    const confirmation = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const { pane, resources, tabId } = setup(() => confirmation);
    pane.requestCloseTab(tabId);
    pane.retargetEntry(tabId, { state: { id: 'replacement' } });
    confirm(true);
    await confirmation;
    expect(pane.entries.has(tabId)).toBe(true);
    for (const resource of resources) expect(resource.onClose).not.toHaveBeenCalled();
  });

  it.each(['force', 'handle', 'forced handle'] as const)(
    'does not acknowledge a programmatic close through %s',
    async (operation) => {
      const { pane, resources, handles, tabId } = setup();
      if (operation === 'force') pane.closeTab(tabId);
      else await handles[0].close({ force: operation === 'forced handle' });
      expect(resources[0].onClose).not.toHaveBeenCalled();
      expect(resources[0].dispose).toHaveBeenCalledOnce();
    }
  );
});

describe('non-closable tab providers', () => {
  it('blocks user close actions (requestCloseTab, closeActiveTab, closeOthers, non-forced handle.close) while allowing programmatic closeTab and forced handle.close', async () => {
    const handles: TabHandle[] = [];
    const registry = createTabRegistry([
      {
        kind: 'chat',
        closable: false,
        resourceKey: (state: { id: string }) => state.id,
        initialize: (_entry, handle: TabHandle) => {
          handles.push(handle);
          return { dispose: vi.fn() };
        },
        dispose() {},
        TabBarItem: () => null,
        TabBarItemDragPreview: () => null,
        TabContent: () => null,
      },
      {
        kind: 'file',
        resourceKey: (state: { id: string }) => state.id,
        initialize: () => ({ dispose: vi.fn() }),
        dispose() {},
        TabBarItem: () => null,
        TabBarItemDragPreview: () => null,
        TabContent: () => null,
      },
    ]);
    const pane = new PaneStore(registry, { viewId: 'test-view' });
    panes.push(pane);

    pane.open('chat', { id: 'chat-1' });
    const chatTabId = pane.activeTabId!;
    pane.open('file', { id: 'file-1' });
    const file1TabId = pane.activeTabId!;
    pane.open('file', { id: 'file-2' });
    const file2TabId = pane.activeTabId!;

    expect(pane.isTabClosable(chatTabId)).toBe(false);
    expect(pane.isTabClosable(file1TabId)).toBe(true);

    // User close attempts on the non-closable tab must be ignored.
    pane.setActiveTab(chatTabId);
    pane.requestCloseTab(chatTabId);
    pane.closeActiveTab();
    await expect(handles[0]!.close()).resolves.toBe(false);
    expect(pane.entries.has(chatTabId)).toBe(true);

    // closeOthers from a file tab must close other closable tabs, never the non-closable chat tab.
    pane.closeOthers(file2TabId);
    expect(pane.entries.has(chatTabId)).toBe(true);
    expect(pane.entries.has(file1TabId)).toBe(false);
    expect(pane.entries.has(file2TabId)).toBe(true);

    // Programmatic forced closes (e.g. deleting from left sidebar) must still work.
    await expect(handles[0]!.close({ force: true })).resolves.toBe(true);
    expect(pane.entries.has(chatTabId)).toBe(false);

    // Reopen and verify direct closeTab() works too.
    pane.open('chat', { id: 'chat-2' });
    const chat2TabId = pane.activeTabId!;
    pane.closeTab(chat2TabId);
    expect(pane.entries.has(chat2TabId)).toBe(false);
  });
});
