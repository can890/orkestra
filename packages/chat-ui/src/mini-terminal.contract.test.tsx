import type { ToolNode, TranscriptItem } from '@orkestra/core/runtimes/acp/api/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatContext } from './chat-context';
import { createChatView } from './chat-view';
import type { ChatMiniTerminalHost, ChatMiniTerminalSnapshot } from './commands';
import { createChatState } from './state/chat-state';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function mount(items: TranscriptItem[], miniTerminal: ChatMiniTerminalHost): HTMLDivElement {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0;width:720px;height:600px;';
  document.body.appendChild(host);
  const context = createChatContext();
  const state = createChatState(context);
  state.transcript.history.seed([{ id: 't1', seq: 0, initiator: 'agent', items }]);
  const view = createChatView({ context, state, parent: host, commands: { miniTerminal } });
  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return host;
}

describe('inline mini terminal & runnable bash blocks', () => {
  it('renders open_mini_terminal cards, runs commands inline, and opens sidebar terminal', async () => {
    const listeners = new Map<string, Set<(s: ChatMiniTerminalSnapshot) => void>>();
    const snapshots = new Map<string, ChatMiniTerminalSnapshot>();

    const hostApi: ChatMiniTerminalHost = {
      subscribe: (id, listener) => {
        let set = listeners.get(id);
        if (!set) {
          set = new Set();
          listeners.set(id, set);
        }
        set.add(listener);
        return () => set.delete(listener);
      },
      getSnapshot: (id) => snapshots.get(id) ?? null,
      run: vi.fn(async (id, command) => {
        const snap: ChatMiniTerminalSnapshot = {
          status: 'running',
          command,
          lines: ['On branch main', 'nothing to commit'],
        };
        snapshots.set(id, snap);
        listeners.get(id)?.forEach((fn) => fn(snap));
      }),
      sendInput: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      openInSidebarTerminal: vi.fn(async () => {}),
      openInChatMiniTerminal: vi.fn(async () => {}),
      attachOutputToDraft: vi.fn(),
    };

    const call: ToolNode = {
      kind: 'mcp-tool-call',
      id: 'mt-1',
      seq: 1,
      toolCallId: 'mt-1',
      title: 'mcp__orkestra-extras__open_mini_terminal',
      server: 'orkestra-extras',
      tool: 'open_mini_terminal',
      status: 'done',
      miniTerminal: {
        title: 'Git Durumu',
        command: 'git status -sb',
        cwd: 'apps/orkestra-desktop',
      },
    };

    const container = mount([call], hostApi);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="chat-mini-terminal-card"]')).not.toBeNull();
    });

    const card = container.querySelector('[data-testid="chat-mini-terminal-card"]')!;
    expect(card.textContent).toContain('Git Durumu');

    const runBtn = card.querySelector<HTMLButtonElement>('button[aria-label="Çalıştır"]')!;
    runBtn.click();

    expect(hostApi.run).toHaveBeenCalledWith('mt-1', 'git status -sb', {
      cwd: 'apps/orkestra-desktop',
    });

    await vi.waitFor(() => {
      expect(card.textContent).toContain('On branch main');
    });

    const sidebarBtn = Array.from(card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Panelde aç')
    )!;
    sidebarBtn.click();
    expect(hostApi.openInSidebarTerminal).toHaveBeenCalledWith('git status -sb', {
      cwd: 'apps/orkestra-desktop',
    });
  });

  it('runs bash code blocks directly in-place with running badge and live output', async () => {
    const listeners = new Map<string, Set<(s: ChatMiniTerminalSnapshot) => void>>();
    const snapshots = new Map<string, ChatMiniTerminalSnapshot>();

    const hostApi: ChatMiniTerminalHost = {
      subscribe: (id, listener) => {
        let set = listeners.get(id);
        if (!set) {
          set = new Set();
          listeners.set(id, set);
        }
        set.add(listener);
        return () => set.delete(listener);
      },
      getSnapshot: (id) => snapshots.get(id) ?? null,
      run: vi.fn(async (id, command) => {
        const runningSnap: ChatMiniTerminalSnapshot = {
          status: 'running',
          command,
          lines: ['Merhaba Sovra!'],
        };
        snapshots.set(id, runningSnap);
        listeners.get(id)?.forEach((fn) => fn(runningSnap));
      }),
      sendInput: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      openInSidebarTerminal: vi.fn(async () => {}),
      openInChatMiniTerminal: vi.fn(async () => {}),
      attachOutputToDraft: vi.fn(),
    };

    const msg: TranscriptItem = {
      kind: 'message',
      id: 'm1',
      seq: 1,
      role: 'assistant',
      text: 'Şu komutu çalıştırabilirsin:\n\n```bash\necho "Merhaba Sovra!"\n```',
    };

    const container = mount([msg], hostApi);
    await vi.waitFor(() => {
      expect(
        container.querySelector('button[aria-label="Sohbet içi mini terminalde çalıştır"]')
      ).not.toBeNull();
    });

    container
      .querySelector<HTMLButtonElement>('button[aria-label="Sohbet içi mini terminalde çalıştır"]')!
      .click();
    expect(hostApi.run).toHaveBeenCalledWith('m1#1', 'echo "Merhaba Sovra!"');

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="code-block-running-badge"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="code-inline-terminal-output"]')?.textContent).toContain(
        'Merhaba Sovra!'
      );
    });

    container
      .querySelector<HTMLButtonElement>('button[aria-label="Sağ paneldeki terminalde çalıştır"]')!
      .click();
    expect(hostApi.openInSidebarTerminal).toHaveBeenCalledWith('echo "Merhaba Sovra!"');
  });
});
