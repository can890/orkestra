import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { clearFocusedTaskSurface, setFocusedTaskSurface } from './focused-task-surface';
import { openFile } from './open-file';
const mocks = vi.hoisted(() => ({
  getTaskComposition: vi.fn(),
  getNavigation: vi.fn(),
  transition: vi.fn(),
}));

vi.mock('@core/features/tasks/contributions/views', () => ({
  taskViewDef: { id: 'task' },
}));

vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: mocks.getNavigation,
}));

vi.mock('@core/primitives/telemetry/browser/focus-tracker', () => ({
  focusTracker: { transition: mocks.transition },
}));

vi.mock('./task-composition-selectors', () => ({
  getTaskComposition: mocks.getTaskComposition,
}));

function fakeComposition() {
  return {
    paneLayout: { open: vi.fn() },
    setFocusedRegion: vi.fn(),
    revealWorkspaceFile: vi.fn(),
  };
}

const CONTEXT = { projectId: 'project-1', taskId: 'task-1' };

describe('openFile placement policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getNavigation.mockReturnValue({ currentRef: { viewId: 'other', params: {} } });
  });

  it('opens a pinned tab in the active pane by default and does not reveal', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);

    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT });

    expect(opened).toBe(true);
    expect(mocks.getTaskComposition).toHaveBeenCalledWith('project-1', 'task-1');
    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/src/a.ts' },
      { preview: false, target: 'active' }
    );
    expect(mocks.transition).not.toHaveBeenCalled();
    expect(composition.setFocusedRegion).not.toHaveBeenCalled();
    expect(composition.revealWorkspaceFile).not.toHaveBeenCalled();
  });

  it('passes preview and right-pane target through to the pane layout', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/src/a.ts'), {
      context: CONTEXT,
      preview: true,
      target: 'right',
    });

    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/src/a.ts' },
      { preview: true, target: 'right' }
    );
  });

  it('reveal moves focus to the editor and reveals the file in the sidebar', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT, reveal: true });

    expect(mocks.transition).toHaveBeenCalledWith({ mainPanel: 'editor' }, 'panel_switch');
    expect(composition.setFocusedRegion).toHaveBeenCalledWith('main');
    expect(composition.revealWorkspaceFile).toHaveBeenCalledWith('/repo/src/a.ts');
  });

  it('defaults the context to the focused task view', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);
    mocks.getNavigation.mockReturnValue({
      currentRef: { viewId: 'task', params: { projectId: 'project-9', taskId: 'task-9' } },
    });

    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'));

    expect(opened).toBe(true);
    expect(mocks.getTaskComposition).toHaveBeenCalledWith('project-9', 'task-9');
  });

  it('falls back to the focused task surface when navigation is not on a task view', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);
    const ref = { projectId: 'project-7', taskId: 'task-7' };
    setFocusedTaskSurface(ref);

    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'));
    clearFocusedTaskSurface(ref);

    expect(opened).toBe(true);
    expect(mocks.getTaskComposition).toHaveBeenCalledWith('project-7', 'task-7');
  });

  it('returns false when no task view is focused and no context is given', () => {
    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'));

    expect(opened).toBe(false);
    expect(mocks.getTaskComposition).not.toHaveBeenCalled();
  });

  it('returns false when the context resolves to no composition', () => {
    mocks.getTaskComposition.mockReturnValue(undefined);

    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT });

    expect(opened).toBe(false);
  });

  it('opens files to the right instead of covering an active AI chat pane when no document pane exists', () => {
    const chatPane = { resolvedTabs: [{ kind: 'acp-chat' }] };
    const composition = {
      paneLayout: {
        activePaneId: 'chat-pane',
        canInsertPane: true,
        focusedPane: chatPane,
        groups: [{ paneId: 'chat-pane', pane: chatPane }],
        open: vi.fn(),
      },
      setFocusedRegion: vi.fn(),
      revealWorkspaceFile: vi.fn(),
    };
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT });

    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/src/a.ts' },
      { preview: false, target: 'right' }
    );
  });

  it('reuses an existing non-chat document pane instead of opening inside the AI chat pane', () => {
    const chatPane = { resolvedTabs: [{ kind: 'acp-chat' }] };
    const docPane = { resolvedTabs: [{ kind: 'file' }] };
    const composition = {
      paneLayout: {
        activePaneId: 'chat-pane',
        canInsertPane: true,
        focusedPane: chatPane,
        groups: [
          { paneId: 'chat-pane', pane: chatPane },
          { paneId: 'doc-pane', pane: docPane },
        ],
        open: vi.fn(),
      },
      setFocusedRegion: vi.fn(),
      revealWorkspaceFile: vi.fn(),
    };
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/src/b.ts'), { context: CONTEXT });

    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/src/b.ts' },
      { preview: false, target: { paneId: 'doc-pane' } }
    );
  });

  it('reuses the active document pane when target is right so consecutive chat file clicks do not spawn extra columns', () => {
    const chatPane = { resolvedTabs: [{ kind: 'acp-chat' }] };
    const docPane = { resolvedTabs: [{ kind: 'file' }] };
    const composition = {
      paneLayout: {
        activePaneId: 'doc-pane',
        canInsertPane: true,
        focusedPane: docPane,
        groups: [
          { paneId: 'chat-pane', pane: chatPane },
          { paneId: 'doc-pane', pane: docPane },
        ],
        open: vi.fn(),
      },
      setFocusedRegion: vi.fn(),
      revealWorkspaceFile: vi.fn(),
    };
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/gen-home-mobile.png'), {
      context: CONTEXT,
      target: 'right',
    });

    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/gen-home-mobile.png' },
      { preview: false, target: { paneId: 'doc-pane' } }
    );
  });
});
