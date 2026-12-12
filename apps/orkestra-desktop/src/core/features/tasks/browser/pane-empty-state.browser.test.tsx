import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PaneEmptyState } from './pane-empty-state';

const mocks = vi.hoisted(() => ({
  createChat: vi.fn(),
  navigate: vi.fn(),
  conversations: new Map(),
  openTab: vi.fn(),
  openModal: vi.fn(),
}));

vi.mock('@core/features/tasks/api/browser/quick-create-task', () => ({
  quickCreateTask: mocks.createChat,
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
}));

vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspaceId: () => 'workspace-1',
  useConversations: () => ({ conversations: mocks.conversations }),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  openModal: mocks.openModal,
  useOpenModal: () => mocks.openModal,
}));

vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({
  BoundShortcut: () => null,
}));

vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open: mocks.openTab } }),
}));

it.each([true, false])('opens a chat without a provider dialog, existing=%s', async (existing) => {
  vi.clearAllMocks();
  mocks.conversations.clear();
  if (existing) {
    mocks.conversations.set('chat-1', { data: { id: 'chat-1', type: 'acp', title: 'Test' } });
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.createChat.mockResolvedValue({ id: 'chat-1', type: 'acp' });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => root.render(<PaneEmptyState />));
    const newChat = [...host.querySelectorAll('button')].find((button) =>
      button.textContent?.includes(existing ? 'Sohbeti aç' : 'Yeni sohbet')
    );
    expect(newChat).toBeDefined();
    await act(async () => newChat?.click());
    if (existing) {
      expect(mocks.createChat).not.toHaveBeenCalled();
      expect(mocks.openTab).toHaveBeenCalledWith(
        'acp-chat',
        { conversationId: 'chat-1' },
        { preview: false }
      );
    } else {
      expect(mocks.createChat).toHaveBeenCalledWith({
        projectId: 'project-1',
        navigate: mocks.navigate,
      });
      expect(mocks.openTab).not.toHaveBeenCalled();
    }
    expect(mocks.openModal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
