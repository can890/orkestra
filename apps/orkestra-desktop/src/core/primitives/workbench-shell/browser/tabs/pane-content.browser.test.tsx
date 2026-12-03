import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TabProvider } from './core/tab-provider';
import { createTabRegistry } from './core/tab-provider-registry';
import { PaneContent } from './pane-content';
import { PaneContext } from './pane-context';
import { PaneStore } from './pane-store';
import { GenericTabItem } from './tab-bar/generic-tab-item';

function createTestProvider(kind: 'editor' | 'textarea'): TabProvider {
  return {
    kind,
    resourceKey: () => kind,
    initialize: () => ({ dispose() {} }),
    dispose: (_entry, resource) => resource.dispose(),
    TabBarItem: ({ tab, host }) => (
      <button data-tabid={tab.tabId} onClick={() => host.setActiveTab(tab.tabId)}>
        {kind}
      </button>
    ),
    TabBarItemDragPreview: () => null,
    TabContent: () => (
      <div
        data-scroll={kind}
        style={{
          position: 'fixed',
          top: 100,
          left: 0,
          width: 400,
          height: 200,
          overflow: 'auto',
        }}
      >
        <div style={{ width: 2000, height: 2000 }}>
          {kind === 'editor' ? <div contentEditable /> : <textarea />}
        </div>
      </div>
    ),
  };
}

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('PaneContent focus restoration', () => {
  let host: HTMLDivElement;
  let root: Root;
  let pane: PaneStore;

  beforeEach(async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    pane = new PaneStore(
      createTabRegistry([createTestProvider('editor'), createTestProvider('textarea')]),
      { viewId: 'test-view' }
    );
    pane.open('editor', {});
    pane.open('textarea', {});

    await act(async () => {
      root.render(
        <PaneContext.Provider
          value={{ paneId: 'test-pane', pane, scopeInstance: undefined, isFocusedPane: true }}
        >
          <PaneContent />
        </PaneContext.Provider>
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    pane.dispose();
    host.remove();
  });

  it.each(['editor', 'textarea'] as const)(
    'restores %s focus after switching away and back without moving either viewport',
    async (kind) => {
      const targetTab = pane.resolvedTabs.find((tab) => tab.kind === kind)!;
      const otherTab = pane.resolvedTabs.find((tab) => tab.kind !== kind)!;
      const viewport = host.querySelector<HTMLElement>(`[data-scroll="${kind}"]`)!;
      const otherViewport = host.querySelector<HTMLElement>(`[data-scroll="${otherTab.kind}"]`)!;
      const editor = viewport.querySelector<HTMLElement>('textarea, [contenteditable="true"]')!;

      async function selectTab(tabId: string): Promise<void> {
        const button = host.querySelector<HTMLButtonElement>(`[data-tabid="${tabId}"]`)!;
        await act(async () => {
          button.focus();
          button.click();
        });
        // PaneStore defers content focus until the selected tab has rendered.
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }

      await selectTab(targetTab.tabId);
      viewport.scrollTop = 1500;
      viewport.scrollLeft = 750;
      expect([viewport.scrollTop, viewport.scrollLeft]).toEqual([1500, 750]);

      await selectTab(otherTab.tabId);
      expect(document.activeElement).not.toBe(editor);
      otherViewport.scrollTop = 1200;
      otherViewport.scrollLeft = 500;

      await selectTab(targetTab.tabId);

      expect(document.activeElement).toBe(editor);
      expect([viewport.scrollTop, viewport.scrollLeft]).toEqual([1500, 750]);
      expect([otherViewport.scrollTop, otherViewport.scrollLeft]).toEqual([1200, 500]);
    }
  );
});

describe('GenericTabItem closable vs non-closable tabs', () => {
  let host: HTMLDivElement;
  let root: Root;
  let pane: PaneStore;

  beforeEach(async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const registry = createTabRegistry([
      {
        kind: 'chat',
        closable: false,
        resourceKey: (s: { id: string }) => s.id,
        initialize: () => ({ dispose() {} }),
        dispose: (_e, r) => r.dispose(),
        TabBarItem: ({ tab, host: h, ctx }) => (
          <GenericTabItem tab={tab} host={h} ctx={ctx} label="Sohbet" />
        ),
        TabBarItemDragPreview: () => null,
        TabContent: () => <div>Chat body</div>,
      },
      {
        kind: 'doc',
        resourceKey: (s: { id: string }) => s.id,
        initialize: () => ({ dispose() {} }),
        dispose: (_e, r) => r.dispose(),
        TabBarItem: ({ tab, host: h, ctx }) => (
          <GenericTabItem tab={tab} host={h} ctx={ctx} label="rapor.csv" />
        ),
        TabBarItemDragPreview: () => null,
        TabContent: () => <div>Doc body</div>,
      },
    ]);
    pane = new PaneStore(registry, { viewId: 'test-view' });
    pane.open('chat', { id: 'c1' });
    pane.open('doc', { id: 'd1' });

    await act(async () => {
      root.render(
        <PaneContext.Provider
          value={{ paneId: 'test-pane', pane, scopeInstance: undefined, isFocusedPane: true }}
        >
          <PaneContent />
        </PaneContext.Provider>
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    pane.dispose();
    host.remove();
  });

  it('omits close button and ignores middle-click on non-closable chat tab while closing normal doc tabs', async () => {
    const chatTab = pane.resolvedTabs.find((t) => t.kind === 'chat')!;
    const docTab = pane.resolvedTabs.find((t) => t.kind === 'doc')!;

    const chatEl = host.querySelector<HTMLElement>(`[data-tabid="${chatTab.tabId}"]`)!;
    const docEl = host.querySelector<HTMLElement>(`[data-tabid="${docTab.tabId}"]`)!;

    expect(chatEl.dataset.closable).toBe('false');
    expect(chatEl.querySelector('button[aria-label^="Close"]')).toBeNull();

    // Middle-click on chat tab must NOT close it.
    await act(async () => {
      chatEl.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
    });
    expect(pane.entries.has(chatTab.tabId)).toBe(true);

    // Closable doc tab renders its close button and closes on click.
    expect(docEl.dataset.closable).toBe('true');
    const closeBtn = docEl.querySelector<HTMLButtonElement>(
      'button[aria-label="Close rapor.csv"]'
    )!;
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn.click();
    });
    expect(pane.entries.has(docTab.tabId)).toBe(false);
    expect(pane.entries.has(chatTab.tabId)).toBe(true);
  });

  it('never overlaps tabs inside a narrow tab bar and scrolls horizontally instead', async () => {
    const style = document.createElement('style');
    style.textContent = `
      .flex { display: flex; }
      .flex-col { flex-direction: column; }
      .flex-1 { flex: 1 1 0%; }
      .shrink-0 { flex-shrink: 0; }
      .shrink { flex-shrink: 1; }
      .min-w-0 { min-width: 0; }
      .min-w-3 { min-width: 12px; }
      .max-w-full { max-width: 100%; }
      .max-w-\\[200px\\] { max-width: 200px; }
      .h-full { height: 100%; }
      .h-9 { height: 36px; }
      .items-center { align-items: center; }
      .overflow-x-auto { overflow-x: auto; }
      .overflow-y-hidden { overflow-y: hidden; }
      .overflow-hidden { overflow: hidden; }
      .relative { position: relative; }
      .absolute { position: absolute; }
      .inset-0 { inset: 0; }
      .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pointer-events-none { pointer-events: none; }
      .size-5 { width: 20px; height: 20px; }
      .px-3 { padding-left: 12px; padding-right: 12px; }
      .pl-3 { padding-left: 12px; }
      .pr-2 { padding-right: 8px; }
      .gap-1 { gap: 4px; }
    `;
    document.head.appendChild(style);

    const narrowHost = document.createElement('div');
    narrowHost.style.cssText = 'width:260px;height:160px;';
    document.body.appendChild(narrowHost);
    const narrowRoot = createRoot(narrowHost);

    const registry = createTabRegistry([
      {
        kind: 'doc',
        resourceKey: (s: { id: string; label: string }) => s.id,
        initialize: (entry: { state: { label: string } }) => ({
          label: entry.state.label,
          dispose() {},
        }),
        dispose: (_e, r) => r.dispose(),
        TabBarItem: ({ tab, host: h, ctx }) => (
          <GenericTabItem
            tab={tab}
            host={h}
            ctx={ctx}
            label={(tab.resource as { label: string }).label}
          />
        ),
        TabBarItemDragPreview: () => null,
        TabContent: () => <div>Doc body</div>,
      },
    ]);
    const narrowPane = new PaneStore(registry, { viewId: 'narrow-view' });
    narrowPane.open('doc', { id: 'd1', label: 'gen-home-desktop.png' });
    narrowPane.open('doc', { id: 'd2', label: 'gen-home-mobile.png' });
    narrowPane.open('doc', { id: 'd3', label: 'gen-settings-tablet.png' });

    try {
      await act(async () => {
        narrowRoot.render(
          <PaneContext.Provider
            value={{
              paneId: 'narrow-pane',
              pane: narrowPane,
              scopeInstance: undefined,
              isFocusedPane: true,
            }}
          >
            <PaneContent trailingSlot={<button type="button">+</button>} />
          </PaneContext.Provider>
        );
      });

      const tabEls = narrowPane.resolvedTabs.map(
        (tab) => narrowHost.querySelector<HTMLElement>(`[data-tabid="${tab.tabId}"]`)!
      );
      expect(tabEls).toHaveLength(3);

      const rects = tabEls.map((el) => el.getBoundingClientRect());
      for (const rect of rects) {
        expect(rect.width).toBeGreaterThanOrEqual(80);
      }
      // Every tab must sit strictly after the previous tab with zero horizontal overlap.
      expect(rects[0]!.right).toBeLessThanOrEqual(rects[1]!.left + 0.5);
      expect(rects[1]!.right).toBeLessThanOrEqual(rects[2]!.left + 0.5);

      // The tab strip must scroll horizontally when tabs exceed the narrow container width.
      const scrollStrip = narrowHost.querySelector<HTMLElement>('.task-tab-bar > div')!;
      expect(scrollStrip.scrollWidth).toBeGreaterThan(scrollStrip.clientWidth);

      // Inactive tab's hidden close button must not intercept clicks when unhovered.
      const inactiveCloseBtn = tabEls[0]!.querySelector<HTMLButtonElement>(
        'button[aria-label^="Close"]'
      )!;
      expect(getComputedStyle(inactiveCloseBtn).pointerEvents).toBe('none');
    } finally {
      await act(async () => narrowRoot.unmount());
      narrowPane.dispose();
      narrowHost.remove();
      style.remove();
    }
  });
});
