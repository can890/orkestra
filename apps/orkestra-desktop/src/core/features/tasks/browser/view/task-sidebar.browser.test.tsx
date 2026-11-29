import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskSidebar } from './task-sidebar';

const mockCloseTerminalDrawer = vi.fn();
const state = observable({
  sidebarTab: 'details' as 'details' | 'changes' | 'files',
  isTerminalDrawerOpen: false,
});

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({
    taskId: 'task-1',
    get sidebarTab() {
      return state.sidebarTab;
    },
    get isTerminalDrawerOpen() {
      return state.isTerminalDrawerOpen;
    },
    space: { isHydrated: true, handle: () => ({ value: { version: '1', layouts: {} }, update: vi.fn() }) },
    chrome: { commands: { closeTerminalDrawer: mockCloseTerminalDrawer } },
  }),
}));

vi.mock('@core/primitives/mementos/browser', () => ({
  createLayoutStorage: () => ({ getItem: () => null, setItem: vi.fn() }),
}));

vi.mock('./task-details-panel', () => ({
  TaskDetailsPanel: ({ terminalDocked }: { terminalDocked?: boolean }) => (
    <div data-testid="mock-details" data-terminal-docked={String(Boolean(terminalDocked))} style={{ height: '100%' }}>
      Details
    </div>
  ),
}));

vi.mock('@core/features/source-control/contributions/browser/changes-panel', () => ({
  ChangesPanel: () => <div data-testid="mock-changes" />,
}));

vi.mock('@core/features/editor/contributions/browser/editor-file-tree', () => ({
  EditorFileTree: () => <div data-testid="mock-files" />,
}));

vi.mock('@core/features/terminals/contributions/browser/task-terminal/terminal-panel', () => ({
  TerminalsPanel: ({ variant }: { variant?: string }) => (
    <div data-testid="mock-sidebar-terminal" data-variant={variant} style={{ height: '100%' }}>
      Terminal 1
    </div>
  ),
}));

describe('TaskSidebar terminal dock', () => {
  let host: HTMLDivElement;
  let root: Root;
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const prev = env.IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    env.IS_REACT_ACT_ENVIRONMENT = true;
    runInAction(() => {
      state.sidebarTab = 'details';
      state.isTerminalDrawerOpen = false;
    });
    mockCloseTerminalDrawer.mockReset();
    host = document.createElement('div');
    host.style.cssText = 'width:340px;height:760px;';
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    env.IS_REACT_ACT_ENVIRONMENT = prev;
  });

  it('mounts the terminal directly in the right sidebar below TaskDetailsPanel with non-zero height', async () => {
    await act(async () => root.render(<TaskSidebar />));
    expect(host.querySelector('[data-testid="sidebar-terminal-dock"]')).toBeNull();

    await act(async () => {
      runInAction(() => {
        state.isTerminalDrawerOpen = true;
      });
    });

    await vi.waitFor(() => {
      const dock = host.querySelector('[data-testid="sidebar-terminal-dock"]');
      expect(dock).not.toBeNull();
      const panel = dock!.closest('[data-slot="resizable-panel"]');
      expect(panel).not.toBeNull();
      expect(panel!.getBoundingClientRect().height).toBeGreaterThan(300);
    });

    expect(mockCloseTerminalDrawer).not.toHaveBeenCalled();

    const detailsRect = host.querySelector('[data-testid="mock-details"]')!.getBoundingClientRect();
    const dockRect = host.querySelector('[data-testid="sidebar-terminal-dock"]')!.getBoundingClientRect();
    expect(dockRect.top).toBeGreaterThan(detailsRect.top + 200);
    expect(host.querySelector('[data-testid="mock-sidebar-terminal"]')?.getAttribute('data-variant')).toBe(
      'sidebar'
    );
  });
});
