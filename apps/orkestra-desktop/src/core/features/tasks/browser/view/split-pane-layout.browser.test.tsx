import '@orkestra/ui/style.css';
import { observable, runInAction } from 'mobx';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskSurfaceContext } from '@core/features/tasks/api/browser/hooks/task-surface-context';
import type { PaneLayoutNode } from '@core/primitives/workbench-shell/api/pane-layout';
import { SplitPaneLayout } from './task-main-column';

const fixture = vi.hoisted(() => ({
  layout: {} as PaneLayoutNode,
  setActiveGroup: vi.fn(),
  splitRight: vi.fn(),
  splitDown: vi.fn(),
  tabsPerPane: 2,
}));
const maximizeState = observable({
  maximizedPaneId: null as string | null,
  autoMaximizedSurface: false,
});
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({
    taskId: 'task-1',
    paneLayout: {
      ...fixture,
      canInsertPane: true,
      get effectiveMaximizedPaneId() {
        return maximizeState.maximizedPaneId;
      },
      get autoMaximizedSurface() {
        return maximizeState.autoMaximizedSurface;
      },
      toggleMaximizePane: (paneId: string) => {
        let next = false;
        runInAction(() => {
          next = maximizeState.maximizedPaneId !== paneId;
          maximizeState.maximizedPaneId = next ? paneId : null;
        });
        return next;
      },
      setAutoMaximizedSurface: (value: boolean) => {
        runInAction(() => {
          maximizeState.autoMaximizedSurface = value;
        });
      },
      groups: ['left', 'right-top', 'right-bottom'].map((paneId) => ({
        paneId,
        pane: {
          resolvedTabs: Array.from({ length: fixture.tabsPerPane }, () => ({
            kind: paneId === 'left' ? 'acp-chat' : 'file',
          })),
        },
      })),
    },
  }),
}));
vi.mock('@core/features/workbench/contributions/browser/tabs/pane-provider', () => ({
  PaneProvider: ({ group, children }: { group: { paneId: string }; children: ReactNode }) => (
    <div data-pane={group.paneId} style={{ height: '100%' }}>
      {children}
    </div>
  ),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-content', () => ({
  PaneContent: ({ trailingSlot }: { trailingSlot: ReactNode }) => <div>{trailingSlot}</div>,
}));
vi.mock('../new-tab-button', () => ({
  NewTabButton: () => <button>Yeni sekme</button>,
}));
vi.mock('../pane-empty-state', () => ({ PaneEmptyState: () => null }));
vi.mock('@core/features/terminals/contributions/browser/task-terminal/terminal-panel', () => ({
  TerminalsPanel: () => null,
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/tab-bar/tab-drag-preview', () => ({
  TabDragPreview: () => null,
}));

const storage = { getItem: () => null, setItem: vi.fn(), deleteEntry: vi.fn() };
describe('mixed split pane layout', () => {
  let container: HTMLDivElement;
  let root: Root;
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = env.IS_REACT_ACT_ENVIRONMENT;
  beforeEach(() => {
    env.IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    fixture.tabsPerPane = 2;
    runInAction(() => {
      maximizeState.maximizedPaneId = null;
      maximizeState.autoMaximizedSurface = false;
    });
    container = document.createElement('div');
    container.style.cssText = 'width:900px;height:600px';
    document.body.append(container);
    root = createRoot(container);
    fixture.layout = {
      kind: 'split',
      id: 'horizontal',
      axis: 'horizontal',
      children: [
        { kind: 'pane', paneId: 'left' },
        {
          kind: 'split',
          id: 'vertical',
          axis: 'vertical',
          children: [
            { kind: 'pane', paneId: 'right-top' },
            { kind: 'pane', paneId: 'right-bottom' },
          ],
        },
      ],
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    env.IS_REACT_ACT_ENVIRONMENT = previous;
  });
  it('renders two stacked panes beside a full-height pane and targets the clicked pane', async () => {
    await act(async () => root.render(<SplitPaneLayout storage={storage} />));
    const rect = (id: string) =>
      container.querySelector(`[data-pane="${id}"]`)!.getBoundingClientRect();
    await vi.waitFor(() => expect(rect('left').height).toBeGreaterThan(500));
    expect(rect('right-top').left).toBeGreaterThan(rect('left').left + 300);
    expect(rect('right-bottom').top).toBeGreaterThan(rect('right-top').top + 150);
    expect(rect('right-bottom').left).toBeCloseTo(rect('right-top').left, 0);
    expect(rect('right-top').height).toBeLessThan(rect('left').height * 0.6);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-pane="right-top"] button[aria-label="Paneli alta böl"]'
        )!
        .click()
    );
    expect(fixture.setActiveGroup).toHaveBeenCalledWith('right-top');
    expect(fixture.splitDown).toHaveBeenCalledOnce();
  });

  it('hides split buttons when a pane only has one tab and expands/restores a side pane via maximize button', async () => {
    fixture.tabsPerPane = 1;
    const setMaximized = vi.fn();
    await act(async () =>
      root.render(
        <TaskSurfaceContext.Provider
          value={{ isActive: true, compact: true, isMaximized: false, setMaximized }}
        >
          <SplitPaneLayout storage={storage} />
        </TaskSurfaceContext.Provider>
      )
    );
    const rect = (id: string) =>
      container.querySelector(`[data-pane="${id}"]`)!.getBoundingClientRect();
    await vi.waitFor(() => expect(rect('left').height).toBeGreaterThan(500));
    expect(container.querySelector('button[aria-label="Paneli sağa böl"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Paneli alta böl"]')).toBeNull();
    // AI conversation pane must not render the '+' new-tab button, while side document panes keep it.
    expect(container.querySelector('[data-pane="left"] button[aria-label="Yeni sekme"]')).toBeNull();
    expect(
      container.querySelector('[data-pane="left"]')?.textContent?.includes('Yeni sekme')
    ).toBe(false);
    expect(
      container.querySelector('[data-pane="right-top"]')?.textContent?.includes('Yeni sekme')
    ).toBe(true);

    // Maximize right-top pane: fills full 900x600 container and requests board surface maximize.
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-pane="right-top"] button[aria-label="Paneli büyüt"]'
        )!
        .click()
    );
    expect(setMaximized).toHaveBeenCalledWith(true);
    await vi.waitFor(() => {
      expect(rect('right-top').width).toBeGreaterThan(850);
      expect(rect('right-top').height).toBeGreaterThan(550);
    });
    expect(rect('left').width).toBe(0);
    expect(rect('right-bottom').height).toBe(0);

    // Restore via Küçült button: returns to split layout and restores board surface.
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-pane="right-top"] button[aria-label="Paneli küçült"]'
        )!
        .click()
    );
    expect(setMaximized).toHaveBeenCalledWith(false);
    await vi.waitFor(() => {
      expect(rect('left').width).toBeGreaterThan(300);
      expect(rect('right-top').height).toBeLessThan(rect('left').height * 0.6);
    });
  });
});
