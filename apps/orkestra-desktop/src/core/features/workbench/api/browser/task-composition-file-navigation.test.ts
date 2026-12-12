import { describe, expect, it, vi } from 'vitest';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';

vi.mock('@core/features/workbench/api/browser/task-tab-registry', () => ({ taskTabView: {} }));

function createTaskCompositionHarness() {
  const open = vi.fn();
  const revealFile = vi.fn();
  const focusRegion = vi.fn();
  const openSidebarTab = vi.fn();
  const taskView = Object.create(TaskComposition.prototype) as TaskComposition;

  Object.defineProperties(taskView, {
    editorView: { configurable: true, value: { revealFile } },
    paneLayout: { value: { open } },
    chrome: { value: { commands: { focusRegion, openSidebarTab } } },
  });

  return {
    open,
    revealFile,
    focusRegion,
    openSidebarTab,
    taskView,
  };
}

describe('TaskComposition workspace file navigation', () => {
  it('reveals an already-open file without opening another tab', () => {
    const harness = createTaskCompositionHarness();

    harness.taskView.revealWorkspaceFile('/repo/src/already-open.ts');

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.openSidebarTab).toHaveBeenCalledWith('files');
    expect(harness.revealFile).toHaveBeenCalledWith('/repo/src/already-open.ts');
  });

  it('skips opening the files sidebar when revealing a path outside the workspace root', () => {
    const harness = createTaskCompositionHarness();
    Object.defineProperty(harness.taskView, 'editorView', {
      value: {
        canRevealFile: () => false,
        revealFile: harness.revealFile,
      },
    });

    harness.taskView.revealWorkspaceFile('/outside/doc.pdf');

    expect(harness.openSidebarTab).not.toHaveBeenCalled();
    expect(harness.revealFile).not.toHaveBeenCalled();
  });
});
