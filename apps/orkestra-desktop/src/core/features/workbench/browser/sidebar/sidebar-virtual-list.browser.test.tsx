import { expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { SidebarVirtualList } from './sidebar-virtual-list';

const fixture = vi.hoisted(() => {
  const rows = Array.from({ length: 300 }, (_, i) => {
    const projectId = 'project-' + Math.floor(i / 3);
    const row = {
      get projectId() {
        return projectId;
      },
    };
    if (i % 3 === 0) return Object.assign(row, { kind: 'project' });
    if (i % 3 === 1) return Object.assign(row, { kind: 'task', taskId: 'task-' + i });
    return Object.assign(row, { kind: 'project-more', hiddenCount: 100, expanded: false });
  });
  return {
    store: {
      sidebarRows: rows,
      orderedProjects: Array.from({ length: 100 }, (_, i) => ({ data: { id: 'project-' + i } })),
      setProjectOrder: vi.fn(),
      setActiveTask: vi.fn(),
      setProjectVisibleTaskLimit: vi.fn(),
      toggleShowAllTasks: vi.fn(),
      searchQuery: '',
      statusFilter: 'all',
    },
  };
});

vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: () => fixture.store,
}));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useWorkspaceSlots: () => ({ currentView: 'home' }),
  useViewParams: () => null,
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: {} }),
}));
vi.mock('@core/features/board/api/browser/board-actions', () => ({
  dropProjectOnMainArea: vi.fn(),
  dropTaskOnMainArea: vi.fn(),
}));
vi.mock('@core/features/board/api/browser/board-eligibility', () => ({
  isBoardEligibleTask: () => true,
}));
vi.mock('@core/features/projects/api/browser/stores/project', () => ({
  isUnregisteredProject: () => false,
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: vi.fn(),
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: vi.fn(),
}));
vi.mock('@core/features/projects/contributions/views', () => ({ projectViewDef: {} }));
vi.mock('@core/features/tasks/contributions/views', () => ({ taskViewDef: {} }));
vi.mock('./project-item', () => ({
  SidebarProjectItem: ({ projectId }: { projectId: string }) => <span>{projectId}</span>,
}));
vi.mock('./task-item', () => ({
  SidebarTaskItem: ({ taskId }: { taskId: string }) => <span>{taskId}</span>,
}));
vi.mock('./sidebar-attention-section', () => ({ SidebarAttentionSection: () => null }));
vi.mock('./sidebar-free-chats', () => ({ SidebarFreeChatsList: () => null }));
vi.mock('./sidebar-settled-list', () => ({ SidebarSettledList: () => null }));

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

it('kaydırırken ekran dışı projeleri taramaz ve sürükleme hedeflerini ölçmez', async () => {
  const screen = await render(<SidebarVirtualList />);
  const scroller = screen.container.querySelector<HTMLElement>('.overflow-y-auto')!;
  scroller.style.cssText = 'height:400px;width:260px;overflow:auto';
  await vi.waitFor(() => expect(scroller.textContent).toContain('task-1'));
  await frame();
  await frame();
  const lastRow = fixture.store.sidebarRows.at(-1)!;
  const distant = vi.spyOn(lastRow, 'projectId', 'get');
  const original = Element.prototype.getBoundingClientRect;
  let measured = 0;
  const spy = vi
    .spyOn(Element.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: Element) {
      if (
        this instanceof HTMLElement &&
        this.style.position === 'absolute' &&
        scroller.contains(this)
      )
        measured++;
      return original.call(this);
    });
  try {
    for (let step = 1; step <= 20; step++) {
      scroller.scrollTop = step * 112;
      await frame();
      await frame();
    }
    await vi.waitFor(() => expect(scroller.textContent).toContain('project-20'));
    expect(scroller.textContent).not.toContain('project-0');
    expect(measured).toBe(0);
    expect(distant).not.toHaveBeenCalled();
    scroller.scrollTop = 0;
    await vi.waitFor(() => expect(scroller.textContent).toContain('project-0'));
    scroller.querySelector('button')!.click();
    expect(fixture.store.toggleShowAllTasks).toHaveBeenCalledWith('project-0');
  } finally {
    spy.mockRestore();
    distant.mockRestore();
  }
});

it('kaydırdıktan sonra görünen projeler arasında sürükleyerek sıralama yapılabilir', async () => {
  const screen = await render(<SidebarVirtualList />);
  const scroller = screen.container.querySelector<HTMLElement>('.overflow-y-auto')!;
  scroller.style.cssText = 'height:400px;width:260px;overflow:auto';
  await vi.waitFor(() => expect(scroller.textContent).toContain('task-1'));
  scroller.scrollTop = 1120;
  const find = (name: string) =>
    [...scroller.querySelectorAll('span')].find((el) => el.textContent === name);
  await vi.waitFor(() => expect(find('project-12')).toBeDefined());
  const start = find('project-11')!;
  const dest = find('project-12')!;
  const source = start.getBoundingClientRect();
  const target = dest.parentElement!.getBoundingClientRect();
  const send = (type: string, y: number) =>
    start.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 8,
        pointerType: 'mouse',
        clientX: source.left + 8,
        clientY: y,
        buttons: type === 'pointerup' ? 0 : 1,
      })
    );
  send('pointerdown', source.top + 5);
  send('pointermove', source.top + 15);
  await frame();
  await frame();
  send('pointermove', target.bottom - 1);
  await frame();
  await frame();
  send('pointerup', target.bottom - 1);
  await vi.waitFor(() => expect(fixture.store.setProjectOrder).toHaveBeenCalledOnce());
  expect(fixture.store.setProjectOrder.mock.calls[0]![0].slice(11, 13)).toEqual([
    'project-12',
    'project-11',
  ]);
});
