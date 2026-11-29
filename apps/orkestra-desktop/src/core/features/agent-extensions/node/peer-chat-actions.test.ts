import { err, ok } from '@orkestra/shared';
import type { Controller } from '@orkestra/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_OUTBOUND_PER_WINDOW,
  MAX_PEER_RELAY_HOPS,
  PEER_GUARD_WINDOW_MS,
  createPeerChatActions,
  createPeerChatActionsFromController,
  formatPeerMessageText,
  resolveTargetChat,
  type PeerChatActionsDeps,
  type PeerChatConversationRecord,
  type PeerChatProjectRecord,
} from './peer-chat-actions';

const PROJECTS: PeerChatProjectRecord[] = [
  { id: 'proj-1', name: 'Orkestra' },
  { id: 'proj-2', name: 'CanSellerAI' },
];

function makeConv(
  overrides: Partial<PeerChatConversationRecord> & Pick<PeerChatConversationRecord, 'id'>
): PeerChatConversationRecord {
  return {
    projectId: 'proj-1',
    taskId: `task-${overrides.id}`,
    title: 'Claude',
    taskName: `Task ${overrides.id}`,
    providerId: 'claude',
    type: 'acp',
    sessionId: null,
    isInitialConversation: true,
    agentStatus: 'idle',
    lastInteractedAt: '2026-11-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeDeps(
  conversations: readonly PeerChatConversationRecord[],
  overrides: Partial<PeerChatActionsDeps> = {}
): PeerChatActionsDeps {
  return {
    getConversations: vi.fn(async () => conversations),
    getProjects: vi.fn(async () => PROJECTS),
    getCachedHistory: vi.fn(async () => ({ turns: [] })),
    attachAcp: vi.fn(async () => ok(undefined)),
    loadAcpHistory: vi.fn(async () => ok({ turns: [] })),
    sendAcpPrompt: vi.fn(async () => ok({ queued: false })),
    hydrateConversation: vi.fn(async () => ok(undefined)),
    sendTuiInput: vi.fn(async () => ok(undefined)),
    randomId: () => '11111111-1111-4111-8111-111111111111',
    ...overrides,
  };
}

describe('formatPeerMessageText', () => {
  it('formats known providers and sanitizes sender titles cleanly', () => {
    expect(
      formatPeerMessageText({
        senderTitle: '  «Backend»\nAPI\r\nRefactor  ',
        senderProvider: 'claude',
        message: '  Can you check migration 0048?  ',
      })
    ).toBe('«Backend API Refactor» sohbetinden mesaj (Claude):\nCan you check migration 0048?');

    expect(
      formatPeerMessageText({
        senderTitle: 'Planner',
        senderProvider: 'opencode',
        message: 'Ready',
      })
    ).toBe('«Planner» sohbetinden mesaj (OpenCode):\nReady');

    expect(
      formatPeerMessageText({
        senderTitle: 'Custom',
        senderProvider: 'glm',
        message: 'Done',
      })
    ).toBe('«Custom» sohbetinden mesaj (GLM):\nDone');

    expect(
      formatPeerMessageText({
        senderTitle: 'Custom',
        senderProvider: 'deepseek',
        message: 'Ping',
      })
    ).toBe('«Custom» sohbetinden mesaj (Deepseek):\nPing');
  });

  it('omits provider label when missing and falls back when sender title is empty', () => {
    expect(
      formatPeerMessageText({
        senderTitle: '  «» \n ',
        senderProvider: null,
        message: 'Hello',
      })
    ).toBe('«Diğer sohbet» sohbetinden mesaj:\nHello');
  });
});

describe('resolveTargetChat', () => {
  const projectMap = new Map(PROJECTS.map((p) => [p.id, p.name]));

  it('resolves by exact conversationId, sessionId, taskId, deep-link, prefix, exact title, and substring', () => {
    const convA = makeConv({
      id: 'conv-alpha-1111',
      taskId: 'task-alpha-1111',
      sessionId: 'sess-provider-9999',
      taskName: 'Auth Refactor',
      title: 'Claude',
    });
    const convB = makeConv({
      id: 'conv-beta-2222',
      taskId: 'task-beta-2222',
      sessionId: 'sess-provider-8888',
      taskName: 'Billing Webhooks',
      title: 'Codex',
      providerId: 'codex',
    });
    const list = [convA, convB];

    expect(resolveTargetChat('conv-alpha-1111', list, projectMap)).toEqual(ok(convA));
    expect(resolveTargetChat('sess-provider-8888', list, projectMap)).toEqual(ok(convB));
    expect(resolveTargetChat('task-beta-2222', list, projectMap)).toEqual(ok(convB));
    expect(resolveTargetChat('orkestra://task/task-alpha-1111', list, projectMap)).toEqual(
      ok(convA)
    );
    expect(resolveTargetChat('sovra://task/task-beta-2222?tab=chat#msg', list, projectMap)).toEqual(
      ok(convB)
    );
    expect(resolveTargetChat('CONV-ALPHA', list, projectMap)).toEqual(ok(convA));
    expect(resolveTargetChat('sess-provider-9', list, projectMap)).toEqual(ok(convA));
    expect(resolveTargetChat('billing webhooks', list, projectMap)).toEqual(ok(convB));
    expect(resolveTargetChat('webhooks', list, projectMap)).toEqual(ok(convB));
  });

  it('prefers ACP over PTY, then isInitialConversation, then most recent activity for shared taskId', () => {
    const ptyInitial = makeConv({
      id: 'conv-pty',
      taskId: 'task-shared',
      type: 'pty',
      isInitialConversation: true,
      lastSessionActivityAt: '2026-11-30T10:00:00.000Z',
    });
    const acpSecondaryOld = makeConv({
      id: 'conv-acp-2',
      taskId: 'task-shared',
      type: 'acp',
      isInitialConversation: false,
      lastSessionActivityAt: '2026-11-30T08:00:00.000Z',
    });
    const acpInitial = makeConv({
      id: 'conv-acp-1',
      taskId: 'task-shared',
      type: 'acp',
      isInitialConversation: true,
      lastSessionActivityAt: '2026-11-30T07:00:00.000Z',
    });

    const resolved = resolveTargetChat(
      'task-shared',
      [ptyInitial, acpSecondaryOld, acpInitial],
      projectMap
    );
    expect(resolved).toEqual(ok(acpInitial));

    const acpNewer = makeConv({
      id: 'conv-acp-newer',
      taskId: 'task-recency',
      type: 'acp',
      isInitialConversation: false,
      updatedAt: '2026-11-30T12:00:00.000Z',
      lastInteractedAt: null,
    });
    const acpOlder = makeConv({
      id: 'conv-acp-older',
      taskId: 'task-recency',
      type: 'acp',
      isInitialConversation: false,
      updatedAt: '2026-11-30T09:00:00.000Z',
      lastInteractedAt: null,
    });
    expect(resolveTargetChat('task-recency', [acpOlder, acpNewer], projectMap)).toEqual(
      ok(acpNewer)
    );
  });

  it('returns an ambiguity error listing up to 6 candidates when multiple chats match', () => {
    const many = Array.from({ length: 8 }, (_, idx) =>
      makeConv({
        id: `conv-deploy-${idx}`,
        taskId: `task-deploy-${idx}`,
        projectId: idx % 2 === 0 ? 'proj-1' : 'proj-2',
        taskName: `Deploy Pipeline ${idx}`,
        providerId: idx % 2 === 0 ? 'claude' : 'codex',
      })
    );

    const res = resolveTargetChat('deploy', many, projectMap);
    expect(res.success).toBe(false);
    if (!res.success) {
      const candidateLines = res.error.split('\n').filter((line) => line.startsWith('- '));
      expect(candidateLines).toHaveLength(6);
      expect(res.error).toContain('conversationId=');
      expect(res.error).toContain('title="Deploy Pipeline');
      expect(res.error).toContain('provider=');
      expect(res.error).toContain('projectName="');
      expect(res.error).toContain('and 2 more');
    }
  });
});

describe('createPeerChatActions', () => {
  it('lists chats with filtering and excludes caller by default', async () => {
    const convA = makeConv({ id: 'conv-a', projectId: 'proj-1', taskName: 'Caller Chat' });
    const convB = makeConv({
      id: 'conv-b',
      projectId: 'proj-2',
      taskName: 'Prime Shipping',
      providerId: 'codex',
    });
    const actions = createPeerChatActions(makeDeps([convA, convB]));

    const listed = await actions.listChats({ callerConversationId: 'conv-a' });
    expect(listed.success).toBe(true);
    if (listed.success) {
      expect(listed.data.chats.map((c) => c.conversationId)).toEqual(['conv-b']);
      expect(listed.data.chats[0]?.projectName).toBe('CanSellerAI');
    }

    const withCurrent = await actions.listChats({
      callerConversationId: 'conv-a',
      includeCurrent: true,
      query: 'caller',
    });
    expect(withCurrent.success).toBe(true);
    if (withCurrent.success) {
      expect(withCurrent.data.chats).toHaveLength(1);
      expect(withCurrent.data.chats[0]?.isCurrent).toBe(true);
    }
  });

  it('reads cached messages, truncates long messages to 1500 chars, and wakes ACP when needed', async () => {
    const longText = 'x'.repeat(2000);
    const convCached = makeConv({ id: 'conv-cached', taskName: 'Cached Chat' });
    const convCold = makeConv({ id: 'conv-cold', taskName: 'Cold Chat', agentStatus: 'idle' });
    const convWorking = makeConv({
      id: 'conv-working',
      taskName: 'Working Chat',
      agentStatus: 'working',
    });

    const attachAcp = vi.fn(async () => ok(undefined));
    const loadAcpHistory = vi.fn(async () =>
      ok({
        turns: [
          {
            items: [
              { kind: 'message', role: 'user', text: 'Live question', createdAt: 100 },
              { kind: 'tool-call', title: 'bash' },
              { kind: 'message', role: 'assistant', text: 'Live answer', createdAt: 200 },
            ],
          },
        ],
      })
    );
    const getCachedHistory = vi.fn(async ({ conversationId }: { conversationId: string }) => {
      if (conversationId === 'conv-cached') {
        return {
          turns: [
            {
              items: [
                { kind: 'message', role: 'user', text: longText, createdAt: 10 },
                { kind: 'message', role: 'assistant', text: 'Short reply', createdAt: 20 },
              ],
            },
          ],
        };
      }
      return { turns: [] };
    });

    const actions = createPeerChatActions(
      makeDeps([convCached, convCold, convWorking], {
        getCachedHistory,
        attachAcp,
        loadAcpHistory,
      })
    );

    const cachedRes = await actions.readChatMessages({
      callerConversationId: 'conv-caller',
      target: 'conv-cached',
    });
    expect(cachedRes.success).toBe(true);
    if (cachedRes.success) {
      expect(cachedRes.data.source).toBe('cache');
      expect(cachedRes.data.messages).toHaveLength(2);
      expect(cachedRes.data.messages[0]?.truncated).toBe(true);
      expect(cachedRes.data.messages[0]?.text.length).toBeLessThanOrEqual(1500);
      expect(cachedRes.data.messages[1]?.text).toBe('Short reply');
    }
    expect(attachAcp).not.toHaveBeenCalled();

    // Cold chat with wakeIfNeeded: true wakes and loads live history.
    const wokenRes = await actions.readChatMessages({
      callerConversationId: 'conv-caller',
      target: 'conv-cold',
      limit: 5,
      wakeIfNeeded: true,
    });
    expect(wokenRes.success).toBe(true);
    if (wokenRes.success) {
      expect(wokenRes.data.source).toBe('live');
      expect(wokenRes.data.messages.map((m) => m.text)).toEqual(['Live question', 'Live answer']);
    }
    expect(attachAcp).toHaveBeenCalledWith({ conversationId: 'conv-cold' });
    expect(loadAcpHistory).toHaveBeenCalledWith({ conversationId: 'conv-cold', limit: 5 });

    // Working chat wakes automatically even when wakeIfNeeded is omitted.
    const workingRes = await actions.readChatMessages({
      callerConversationId: 'conv-caller',
      target: 'conv-working',
    });
    expect(workingRes.success).toBe(true);
    if (workingRes.success) {
      expect(workingRes.data.source).toBe('live');
    }
    expect(attachAcp).toHaveBeenCalledWith({ conversationId: 'conv-working' });
  });

  it('rejects self-messaging', async () => {
    const convA = makeConv({ id: 'conv-self', taskName: 'Self Chat' });
    const actions = createPeerChatActions(makeDeps([convA]));

    const res = await actions.sendChatMessage({
      callerConversationId: 'conv-self',
      target: 'conv-self',
      message: 'Hello me',
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.toLowerCase()).toContain('current chat');
    }
  });

  it('delivers ACP messages with attach + sendPrompt across auto, queue, and steer modes', async () => {
    const sender = makeConv({
      id: 'conv-sender',
      projectId: 'proj-1',
      taskId: 'task-sender',
      taskName: 'Frontend UI',
      providerId: 'claude',
    });
    const target = makeConv({
      id: 'conv-target',
      projectId: 'proj-2',
      taskId: 'task-target',
      taskName: 'Backend API',
      providerId: 'codex',
      type: 'acp',
    });

    const attachAcp = vi.fn<PeerChatActionsDeps['attachAcp']>(async () => ok(undefined));
    const sendAcpPrompt = vi
      .fn<PeerChatActionsDeps['sendAcpPrompt']>()
      .mockResolvedValueOnce(ok({ queued: false }))
      .mockResolvedValueOnce(ok({ queued: true }))
      .mockResolvedValueOnce(ok({ queued: false, steered: true }));

    const actions = createPeerChatActions(
      makeDeps([sender, target], { attachAcp, sendAcpPrompt })
    );

    const first = await actions.sendChatMessage({
      callerConversationId: 'conv-sender',
      target: 'Backend API',
      message: 'Please share the endpoint schema.',
      delivery: 'auto',
      expectReply: true,
    });
    expect(first.success).toBe(true);
    if (first.success) {
      expect(first.data.delivered).toBe(true);
      expect(first.data.mode).toBe('started');
      expect(first.data.relayHop).toBe(1);
      expect(first.data.maxRelayHops).toBe(MAX_PEER_RELAY_HOPS);
      expect(first.data.visibleText).toBe(
        '«Frontend UI» sohbetinden mesaj (Claude):\nPlease share the endpoint schema.'
      );
    }
    expect(attachAcp).toHaveBeenCalledWith({ conversationId: 'conv-target' });
    expect(sendAcpPrompt).toHaveBeenNthCalledWith(1, {
      conversationId: 'conv-target',
      promptId: '11111111-1111-4111-8111-111111111111',
      placement: 'auto',
      prompt: {
        text: '«Frontend UI» sohbetinden mesaj (Claude):\nPlease share the endpoint schema.',
        hiddenContext: expect.stringContaining('<sovra_peer_message '),
      },
    });
    const firstHidden = sendAcpPrompt.mock.calls[0]![0].prompt.hiddenContext as string;
    expect(firstHidden).toContain('sender_conversation_id="conv-sender"');
    expect(firstHidden).toContain('sender_task_id="task-sender"');
    expect(firstHidden).toContain('sender_project_id="proj-1"');
    expect(firstHidden).toContain('target_conversation_id="conv-target"');
    expect(firstHidden).toContain('expect_reply="true"');
    expect(firstHidden).toContain('relay_hop="1"');

    const second = await actions.sendChatMessage({
      callerConversationId: 'conv-sender',
      target: 'conv-target',
      message: 'Queued note',
      delivery: 'queue',
    });
    expect(second.success).toBe(true);
    if (second.success) expect(second.data.mode).toBe('queued');

    const third = await actions.sendChatMessage({
      callerConversationId: 'conv-sender',
      target: 'conv-target',
      message: 'Urgent steer',
      delivery: 'steer',
    });
    expect(third.success).toBe(true);
    if (third.success) expect(third.data.mode).toBe('steered');
  });

  it('hydrates and sends carriage-returned input for PTY target chats', async () => {
    const sender = makeConv({ id: 'conv-sender', taskName: 'Coordinator', providerId: 'gemini' });
    const ptyTarget = makeConv({
      id: 'conv-pty',
      projectId: 'proj-2',
      taskId: 'task-pty',
      taskName: 'Terminal Worker',
      providerId: 'claude',
      type: 'pty',
    });
    const hydrateConversation = vi.fn(async () => ok(undefined));
    const sendTuiInput = vi.fn(async () => ok(undefined));

    const actions = createPeerChatActions(
      makeDeps([sender, ptyTarget], { hydrateConversation, sendTuiInput })
    );

    const res = await actions.sendChatMessage({
      callerConversationId: 'conv-sender',
      target: 'conv-pty',
      message: 'Run diagnostics',
    });

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.mode).toBe('tui_input');
      expect(res.data.delivered).toBe(true);
    }
    expect(hydrateConversation).toHaveBeenCalledWith({
      projectId: 'proj-2',
      taskId: 'task-pty',
      conversationId: 'conv-pty',
    });
    expect(sendTuiInput).toHaveBeenCalledWith({
      conversationId: 'conv-pty',
      data: '«Coordinator» sohbetinden mesaj (Gemini):\nRun diagnostics\r',
    });
  });

  it('enforces the pair relay loop cap and warns near the cap, then resets after 5 minutes', async () => {
    let clock = 1_000_000;
    const convA = makeConv({ id: 'conv-a', taskName: 'Chat A' });
    const convB = makeConv({ id: 'conv-b', taskName: 'Chat B' });
    const sendAcpPrompt = vi.fn<PeerChatActionsDeps['sendAcpPrompt']>(async () =>
      ok({ queued: false })
    );

    const actions = createPeerChatActions(
      makeDeps([convA, convB], { now: () => clock, sendAcpPrompt })
    );

    for (let i = 1; i <= MAX_PEER_RELAY_HOPS; i += 1) {
      const from = i % 2 === 1 ? 'conv-a' : 'conv-b';
      const to = i % 2 === 1 ? 'conv-b' : 'conv-a';
      const res = await actions.sendChatMessage({
        callerConversationId: from,
        target: to,
        message: `Hop ${i}`,
      });
      expect(res.success).toBe(true);
      if (res.success) expect(res.data.relayHop).toBe(i);
    }

    // Hop 5 (MAX - 1) included the loop warning in hiddenContext.
    const hop5Hidden = sendAcpPrompt.mock.calls[MAX_PEER_RELAY_HOPS - 2]![0].prompt
      .hiddenContext as string;
    expect(hop5Hidden).toContain('WARNING');

    // Hop 7 within the same 5-minute window is blocked.
    const blocked = await actions.sendChatMessage({
      callerConversationId: 'conv-a',
      target: 'conv-b',
      message: 'Too many hops',
    });
    expect(blocked.success).toBe(false);
    if (!blocked.success) {
      expect(blocked.error).toContain('peer_loop_limit_reached');
    }

    // After the rolling window elapses, delivery is allowed again.
    clock += PEER_GUARD_WINDOW_MS + 1;
    const afterWindow = await actions.sendChatMessage({
      callerConversationId: 'conv-a',
      target: 'conv-b',
      message: 'Fresh window',
    });
    expect(afterWindow.success).toBe(true);
    if (afterWindow.success) expect(afterWindow.data.relayHop).toBe(1);
  });

  it('enforces outbound burst rate limit per sender', async () => {
    const sender = makeConv({ id: 'conv-sender', taskName: 'Broadcaster' });
    const targets = Array.from({ length: MAX_OUTBOUND_PER_WINDOW + 1 }, (_, i) =>
      makeConv({ id: `conv-t-${i}`, taskId: `task-t-${i}`, taskName: `Target ${i}` })
    );
    const actions = createPeerChatActions(makeDeps([sender, ...targets], { now: () => 500_000 }));

    for (let i = 0; i < MAX_OUTBOUND_PER_WINDOW; i += 1) {
      const res = await actions.sendChatMessage({
        callerConversationId: 'conv-sender',
        target: `conv-t-${i}`,
        message: `Broadcast ${i}`,
      });
      expect(res.success).toBe(true);
    }

    const blocked = await actions.sendChatMessage({
      callerConversationId: 'conv-sender',
      target: `conv-t-${MAX_OUTBOUND_PER_WINDOW}`,
      message: 'Over burst cap',
    });
    expect(blocked.success).toBe(false);
    if (!blocked.success) {
      expect(blocked.error).toContain('peer_loop_limit_reached');
    }
  });

  it('bridges wire conversations controller procedures cleanly via createPeerChatActionsFromController', async () => {
    const convA = makeConv({ id: 'conv-a', taskName: 'Alpha' });
    const convB = makeConv({ id: 'conv-b', taskName: 'Beta', type: 'acp' });

    const call = vi.fn(async (path: string) => {
      if (path === 'getConversations') return [convA, convB];
      if (path === 'acp.attach') return ok(undefined);
      if (path === 'acp.sendPrompt') return ok({ queued: true });
      if (path === 'acp.getCachedHistory') return { turns: [] };
      return err({ type: 'unexpected' });
    });
    const controller: Controller = {
      call,
      resolveLive: () => null,
      acquireLive: () => null,
    };

    const actions = createPeerChatActionsFromController({
      conversationsController: controller,
      getProjects: async () => PROJECTS,
    });

    const sent = await actions.sendChatMessage({
      callerConversationId: 'conv-a',
      target: 'Beta',
      message: 'Controller bridge test',
    });
    expect(sent.success).toBe(true);
    if (sent.success) expect(sent.data.mode).toBe('queued');
    expect(call).toHaveBeenCalledWith('getConversations', undefined);
    expect(call).toHaveBeenCalledWith('acp.attach', { conversationId: 'conv-b' });
    expect(call).toHaveBeenCalledWith(
      'acp.sendPrompt',
      expect.objectContaining({
        conversationId: 'conv-b',
        placement: 'auto',
      })
    );
  });
});
