import '@orkestra/ui/style.css';
import '@renderer/index.css';
import { DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Tooltip } from '@orkestra/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TaskContextMenu } from '@core/features/tasks/contributions/browser/task-context-menu';
import { openModal } from '@core/manifests/browser/modal-api';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';
import { ModalRenderer } from '@renderer/lib/modal/modal-renderer';
import { SidebarMenuAction, SidebarMenuRow } from './sidebar-primitives';

const preflightMock = vi.hoisted(() => ({
  fn: vi.fn(),
}));

vi.mock('@core/features/tasks/api/browser/client', () => ({
  getTasksWireClient: async () => ({
    getDeletePreflight: (input: unknown) => preflightMock.fn(input),
  }),
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@core/features/tasks/api/browser/task-state/task-selectors')
    >();
  return {
    ...actual,
    taskHostActionAvailability: () => ({ kind: 'enabled' }),
  };
});

vi.mock('@core/features/tasks/api/browser/hooks/useTaskSettings', () => ({
  useTaskSettings: () => ({ deleteBranchByDefault: false }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function SortableMenuRow({
  onSnooze,
  onCustomSnooze,
  onDelete,
  onOpenTask,
  onOpenChange,
}: {
  onSnooze: (durationMs: number) => void;
  onCustomSnooze: () => void;
  onDelete: () => void;
  onOpenTask?: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const { setNodeRef, listeners } = useSortable({ id: 'task::p1::t1' });
  return (
    <div ref={setNodeRef} {...listeners}>
      <TaskContextMenu
        isPinned={false}
        canPin
        isArchived={false}
        onPin={vi.fn()}
        onUnpin={vi.fn()}
        onRename={vi.fn()}
        onArchive={vi.fn()}
        onSnooze={onSnooze}
        onCustomSnooze={onCustomSnooze}
        onDelete={onDelete}
        onOpenChange={onOpenChange}
      >
        <Tooltip.Root>
          <Tooltip.Trigger
            render={
              <SidebarMenuRow
                data-testid="sidebar-row"
                style={{ width: 200, height: 34 }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={onOpenTask}
              >
                <SidebarMenuAction aria-label="Open task Yeni sohbet">
                  <span>Yeni sohbet</span>
                </SidebarMenuAction>
              </SidebarMenuRow>
            }
          />
          <Tooltip.Content side="right">Yeni sohbet</Tooltip.Content>
        </Tooltip.Root>
      </TaskContextMenu>
    </div>
  );
}

function Harness({
  onSnooze,
  onCustomSnooze,
  onDelete,
  onOpenTask,
  onOpenChange,
  queryClient,
}: {
  onSnooze: (durationMs: number) => void;
  onCustomSnooze: () => void;
  onDelete: () => void;
  onOpenTask?: () => void;
  onOpenChange?: (open: boolean) => void;
  queryClient?: QueryClient;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const qc = queryClient ?? new QueryClient();
  return (
    <QueryClientProvider client={qc}>
      <style>{`[data-slot="dialog-content"]{position:fixed;z-index:50;left:50%;top:50%;transform:translate(-50%,-50%);width:380px;background:#18181c;border-radius:12px;}`}</style>
      <Tooltip.Provider delay={300}>
        <ThemeProvider theme="emdark" onThemeChange={vi.fn()}>
          <ModalRenderer />
          <DndContext sensors={sensors}>
            <SortableContext items={['task::p1::t1']} strategy={verticalListSortingStrategy}>
              <SortableMenuRow
                onSnooze={onSnooze}
                onCustomSnooze={onCustomSnooze}
                onDelete={onDelete}
                onOpenTask={onOpenTask}
                onOpenChange={onOpenChange}
              />
            </SortableContext>
          </DndContext>
        </ThemeProvider>
      </Tooltip.Provider>
    </QueryClientProvider>
  );
}

async function flushUi(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('TaskContextMenu delete & custom snooze modals inside SortableContext', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    for (const entry of [...modalStore.stack]) {
      modalStore.removeEntry(entry.key);
    }
    await act(async () => root.unmount());
    host.remove();
  });

  it('opens customSnoozeModal on first click and resolves chosen timestamp', async () => {
    let resolvedUntil: number | undefined;
    const onCustomSnooze = () => {
      void openModal('customSnoozeModal', { taskName: 'Yeni sohbet' }).then((outcome) => {
        if (outcome.success) resolvedUntil = outcome.data;
      });
    };

    await act(async () => {
      root.render(
        <Harness onSnooze={vi.fn()} onCustomSnooze={onCustomSnooze} onDelete={vi.fn()} />
      );
    });

    const row = host.querySelector('[data-testid="sidebar-row"]') as HTMLElement;
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 20 })
      );
    });
    await flushUi();

    const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    const customSnoozeItem = items.find((el) => el.textContent?.includes('Özel tarih ve saat'));
    expect(customSnoozeItem).toBeTruthy();

    await act(async () => {
      customSnoozeItem!.click();
    });
    await flushUi();

    expect(modalStore.activeModalId).toBe('customSnoozeModal');
    const dialog = document.querySelector('[data-slot="dialog-content"]');
    expect(dialog).toBeTruthy();

    const submitButton = Array.from(dialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Ertele')
    ) as HTMLButtonElement;
    expect(submitButton).toBeTruthy();

    await act(async () => {
      submitButton.click();
    });
    await flushUi();

    expect(resolvedUntil).toBeTypeOf('number');
    expect(resolvedUntil!).toBeGreaterThan(Date.now());
    expect(modalStore.isOpen).toBe(false);
  });

  it('opens confirm modal on first Delete click without immediate outside-press dismiss', async () => {
    const onDelete = () => {
      void openModal('confirmActionModal', {
        title: 'Delete task',
        description: 'Confirm delete',
        confirmLabel: 'Delete',
      });
    };

    await act(async () => {
      root.render(<Harness onSnooze={vi.fn()} onCustomSnooze={vi.fn()} onDelete={onDelete} />);
    });

    const row = host.querySelector('[data-testid="sidebar-row"]') as HTMLElement;
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 20 })
      );
    });
    await flushUi();

    const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    const deleteItem = items.find((el) => el.textContent?.includes('Delete'));
    expect(deleteItem).toBeTruthy();

    await act(async () => {
      deleteItem!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      deleteItem!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      deleteItem!.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      deleteItem!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      deleteItem!.click();
    });
    await flushUi(120);

    expect(modalStore.activeModalId).toBe('confirmActionModal');
    expect(modalStore.isOpen).toBe(true);
  });

  it('fires onSnooze on first click of preset snooze item', async () => {
    const onSnooze = vi.fn();

    await act(async () => {
      root.render(<Harness onSnooze={onSnooze} onCustomSnooze={vi.fn()} onDelete={vi.fn()} />);
    });

    const row = host.querySelector('[data-testid="sidebar-row"]') as HTMLElement;
    await act(async () => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 20 })
      );
    });
    await flushUi();

    const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    const thirtyMinItem = items.find((el) => el.textContent?.includes('30 dakika'));
    expect(thirtyMinItem).toBeTruthy();

    await act(async () => {
      thirtyMinItem!.click();
    });
    await flushUi();

    expect(onSnooze).toHaveBeenCalledWith(30 * 60_000);
  });

  it('deletes on FIRST real Playwright right-click -> Delete -> DeleteTaskModal confirm click', async () => {
    await page.viewport(1024, 800);
    preflightMock.fn.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return {
        tasks: [
          {
            taskId: 't1',
            hasWorktree: true,
            hasUncommittedChanges: true,
            hasDeletableBranch: true,
            hostReachable: true,
          },
        ],
      };
    });

    const outcomes: unknown[] = [];
    const onOpenTask = vi.fn(() => {
      // Simulate real NavigationStore.commit dismissing modals on navigation
      modalStore.dismissAll('navigation');
    });
    const onDelete = () => {
      void openModal('deleteTaskModal', {
        projectId: 'p1',
        tasks: [{ taskId: 't1', taskName: 'Yeni sohbet' }],
      }).then((outcome) => {
        outcomes.push(outcome);
      });
    };

    const qc = new QueryClient();
    const onOpenChange = vi.fn((open: boolean) => {
      if (!open) return;
      void qc.prefetchQuery({
        queryKey: ['deleteTaskPreflight', 'p1', ['t1']],
        staleTime: Infinity,
        queryFn: async () => (await preflightMock.fn({ projectId: 'p1', taskIds: ['t1'] })).tasks,
      });
    });

    await act(async () => {
      root.render(
        <Harness
          onSnooze={vi.fn()}
          onCustomSnooze={vi.fn()}
          onDelete={onDelete}
          onOpenTask={onOpenTask}
          onOpenChange={onOpenChange}
          queryClient={qc}
        />
      );
    });

    // Real Playwright right-click on the sidebar row
    await userEvent.click(page.getByTestId('sidebar-row'), { button: 'right' });
    await flushUi(80);
    expect(onOpenChange.mock.calls.some(([open]) => open === true)).toBe(true);

    const deleteMenuItem = page.getByRole('menuitem', { name: 'Delete' });
    await expect.element(deleteMenuItem).toBeVisible();

    // Real Playwright left-click on ContextMenu Delete item
    await userEvent.click(deleteMenuItem);
    await flushUi(160);

    expect(onOpenTask).not.toHaveBeenCalled();
    expect(modalStore.activeModalId).toBe('deleteTaskModal');

    const confirmBtn = page.getByRole('button', { name: /^Delete/ });
    await expect.element(confirmBtn).toBeEnabled();

    await userEvent.click(confirmBtn);
    await flushUi(120);

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ success: true });
  });
});
