import '@orkestra/ui/style.css';
import { Tooltip } from '@orkestra/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  FREE_CHAT_PROJECT_ID,
  freeChatProjectIdForHost,
  type FreeChatHostTarget,
} from '@core/primitives/projects/api';
import type { ConnectionState, SshConfig } from '@core/primitives/ssh/api';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';
import { SidebarNewChatButton } from './sidebar-free-chats';

const mocks = vi.hoisted(() => ({
  connections: [] as SshConfig[],
  connectionStates: new Map<string, ConnectionState>(),
  ensureFreeChatProject: vi.fn(),
  resolveQuickConversationAgent: vi.fn(),
  createTask: vi.fn(),
  openCreatedTask: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('@core/features/machines/contributions/app-stores', () => ({
  getMachinesStore: () => ({
    get connections() {
      return mocks.connections;
    },
    stateFor: (id: string) => mocks.connectionStates.get(id) ?? 'disconnected',
  }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', async (importOriginal) => {
  const actual = await importOriginal<
    Record<string, unknown>
  >();
  return {
    ...actual,
    getProjectManagerStore: () => ({
      ensureFreeChatProject: mocks.ensureFreeChatProject,
    }),
  };
});

vi.mock('@core/features/conversations/api/browser/quick-conversation', () => ({
  resolveQuickConversationAgent: mocks.resolveQuickConversationAgent,
}));

vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', async (importOriginal) => {
  const actual = await importOriginal<
    Record<string, unknown>
  >();
  return {
    ...actual,
    getTaskManagerStore: () => ({
      createTask: mocks.createTask,
    }),
  };
});

vi.mock('./task-item', () => ({
  SidebarTaskItem: () => null,
}));

vi.mock('@core/features/board/api/browser/board-actions', () => ({
  openCreatedTask: mocks.openCreatedTask,
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

function renderNewChatButton(root: Root) {
  return act(async () => {
    root.render(
      <Tooltip.Provider delay={0}>
        <ThemeProvider theme="emdark" onThemeChange={vi.fn()}>
          <div style={{ width: 260 }}>
            <SidebarNewChatButton />
          </div>
        </ThemeProvider>
      </Tooltip.Provider>
    );
  });
}

describe('SidebarNewChatButton machine picker', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connections = [];
    mocks.connectionStates.clear();
    mocks.resolveQuickConversationAgent.mockResolvedValue({
      provider: 'claude',
      type: 'acp',
      autoApprove: false,
    });
    mocks.createTask.mockResolvedValue(undefined);
    mocks.ensureFreeChatProject.mockImplementation(async (target?: FreeChatHostTarget) => {
      if (target?.type === 'ssh') {
        return {
          type: 'ssh',
          id: freeChatProjectIdForHost(target),
          connectionId: target.connectionId,
          name: 'Sohbetler',
          path: '/home/selim/.local/share/orkestra/free-chats',
          baseRef: null,
          repositoryWorkspaceId: `ws-${target.connectionId}`,
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        };
      }
      return {
        type: 'local',
        id: FREE_CHAT_PROJECT_ID,
        name: 'Sohbetler',
        path: '/Users/selim/.local/share/orkestra/free-chats',
        baseRef: null,
        repositoryWorkspaceId: 'ws-local',
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      };
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('starts a local chat directly when no SSH machines are configured', async () => {
    await renderNewChatButton(root);

    const btn = page.getByRole('button', { name: 'Yeni sohbet' });
    await userEvent.click(btn);

    expect(mocks.ensureFreeChatProject).toHaveBeenCalledWith({ type: 'local' });
    expect(mocks.resolveQuickConversationAgent).toHaveBeenCalledWith();
    expect(mocks.createTask).toHaveBeenCalledTimes(1);
    expect(mocks.openCreatedTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: FREE_CHAT_PROJECT_ID }),
      mocks.navigate
    );
  });

  it('asks which machine to run on when SSH machines exist and starts a chat on the chosen SSH host', async () => {
    mocks.connections = [
      {
        id: 'huawei-1',
        name: 'Huawei',
        host: '100.64.0.10',
        port: 22,
        username: 'selim',
        authType: 'key',
      },
      {
        id: 'vps-2',
        name: 'Prod VPS',
        host: '198.51.100.5',
        port: 22,
        username: 'root',
        authType: 'agent',
      },
    ];
    mocks.connectionStates.set('huawei-1', 'connected');
    mocks.connectionStates.set('vps-2', 'disconnected');

    await renderNewChatButton(root);

    const trigger = page.getByRole('button', { name: 'Yeni sohbet' });
    await userEvent.click(trigger);

    await expect.element(page.getByText('Nerede çalışacaksın?')).toBeVisible();
    await expect.element(page.getByText('Huawei')).toBeVisible();
    await expect.element(page.getByText('Prod VPS')).toBeVisible();

    await userEvent.click(page.getByText('Huawei'));

    expect(mocks.ensureFreeChatProject).toHaveBeenCalledWith({
      type: 'ssh',
      connectionId: 'huawei-1',
    });
    expect(mocks.resolveQuickConversationAgent).toHaveBeenCalledWith('huawei-1');
    expect(mocks.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: freeChatProjectIdForHost({ type: 'ssh', connectionId: 'huawei-1' }),
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: {
            kind: 'repository-instance',
            workspaceId: 'ws-huawei-1',
          },
        },
      })
    );
    expect(mocks.openCreatedTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: freeChatProjectIdForHost({ type: 'ssh', connectionId: 'huawei-1' }),
      }),
      mocks.navigate
    );
  });

  it('allows selecting the local Mac option from the picker', async () => {
    mocks.connections = [
      {
        id: 'huawei-1',
        name: 'Huawei',
        host: '100.64.0.10',
        port: 22,
        username: 'selim',
        authType: 'key',
      },
    ];
    mocks.connectionStates.set('huawei-1', 'connected');

    await renderNewChatButton(root);

    await userEvent.click(page.getByRole('button', { name: 'Yeni sohbet' }));
    await userEvent.click(page.getByText('Bu bilgisayar'));

    expect(mocks.ensureFreeChatProject).toHaveBeenCalledWith({ type: 'local' });
    expect(mocks.resolveQuickConversationAgent).toHaveBeenCalledWith();
    expect(mocks.openCreatedTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: FREE_CHAT_PROJECT_ID }),
      mocks.navigate
    );
  });
});
