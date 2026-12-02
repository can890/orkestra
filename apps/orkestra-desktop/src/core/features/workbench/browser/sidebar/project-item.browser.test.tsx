import '@orkestra/ui/style.css';
import { Tooltip } from '@orkestra/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  createRegisteredProject,
  createUnregisteredProject,
  type ProjectStore,
} from '@core/features/projects/api/browser/stores/project';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';
import { SidebarProjectItem } from './project-item';

const mocks = vi.hoisted(() => ({
  projects: new Map<string, ProjectStore>(),
  navigate: vi.fn(),
  openIn: vi.fn(),
  copyTextToClipboard: vi.fn(),
  toggleProjectExpanded: vi.fn(),
  expandProject: vi.fn(),
  quickCreateTask: vi.fn(),
}));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({
    openIn: mocks.openIn,
  }),
  copyTextToClipboard: mocks.copyTextToClipboard,
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: (projectId: string) => mocks.projects.get(projectId),
  getProjectHostAccess: () => ({ state: { kind: 'ready' } }),
  projectViewKind: () => 'ready',
}));

vi.mock('@core/features/projects/contributions/browser/use-confirm-delete-project', () => ({
  useConfirmDeleteProject: () => vi.fn(),
}));

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => null,
}));

vi.mock('@core/features/tasks/api/browser/quick-create-task', () => ({
  quickCreateTask: mocks.quickCreateTask,
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  taskHostActionAvailability: () => ({ kind: 'enabled' }),
}));

vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: () => ({
    effectiveExpandedProjectIds: new Set<string>(),
    toggleProjectExpanded: mocks.toggleProjectExpanded,
    expandProject: mocks.expandProject,
  }),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => vi.fn(),
}));

vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: {
    getLiveActionDisabledReason: () => undefined,
    defaultLiveActionDisabledReason: 'Unavailable',
  },
}));

vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({
  BoundShortcut: () => null,
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
  useViewParams: () => null,
  useWorkspaceSlots: () => ({ currentView: 'home' }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function renderProjectRow(root: Root, projectId: string) {
  return act(async () => {
    root.render(
      <Tooltip.Provider delay={0}>
        <ThemeProvider theme="emdark" onThemeChange={vi.fn()}>
          <div style={{ width: 260 }}>
            <SidebarProjectItem projectId={projectId} />
          </div>
        </ThemeProvider>
      </Tooltip.Provider>
    );
  });
}

describe('SidebarProjectItem path action button', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.projects.clear();
    mocks.openIn.mockResolvedValue({ success: true });
    mocks.copyTextToClipboard.mockResolvedValue({ success: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('opens the local project folder directly without triggering project navigation', async () => {
    mocks.projects.set(
      'local-1',
      createRegisteredProject({
        type: 'local',
        id: 'local-1',
        name: 'Kombina',
        path: '/Users/selim/Developer/Kombina',
        baseRef: 'main',
        repositoryWorkspaceId: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      })
    );

    await renderProjectRow(root, 'local-1');

    const openBtn = page.getByRole('button', { name: 'Kombina klasörünü aç' });
    await expect.element(openBtn).toBeVisible();
    await userEvent.click(openBtn);

    expect(mocks.openIn).toHaveBeenCalledWith({
      app: 'finder',
      path: '/Users/selim/Developer/Kombina',
    });
    expect(mocks.copyTextToClipboard).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('copies the remote path for SSH projects without triggering project navigation', async () => {
    mocks.projects.set(
      'ssh-1',
      createRegisteredProject({
        type: 'ssh',
        id: 'ssh-1',
        name: 'cansellerai',
        path: '/opt/cansellerai',
        connectionId: 'huawei',
        baseRef: 'main',
        repositoryWorkspaceId: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      })
    );

    await renderProjectRow(root, 'ssh-1');

    const copyBtn = page.getByRole('button', { name: 'cansellerai dosya yolunu kopyala' });
    await expect.element(copyBtn).toBeVisible();
    await userEvent.click(copyBtn);

    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith('/opt/cansellerai');
    expect(mocks.openIn).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('disables the path button while a project is still unregistered', async () => {
    mocks.projects.set(
      'pending-1',
      createUnregisteredProject('pending-1', 'Yeni Proje', {
        kind: 'running',
        stage: 'cloning',
      })
    );

    await renderProjectRow(root, 'pending-1');

    const openBtn = page.getByRole('button', { name: 'Yeni Proje klasörünü aç' });
    await expect.element(openBtn).toBeDisabled();
  });
});
