import { isOk } from '@orkestra/shared';
import { deferred } from '@orkestra/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput, nativeSubagentContextBlock } from '../acp-test-support';
import { AcpRuntime } from './runtime';

const STEERING_META = { steering: { supported: true } };

async function launch(options: { advertise?: boolean } = {}) {
  const h = makeAcpHarness();
  h.agent.initialize.mockResolvedValue({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true },
    ...(options.advertise === false ? {} : { _meta: STEERING_META }),
  });
  const rt = new AcpRuntime(h.deps);
  const started = await rt.launchSession(makeStartInput({ conversationId: 'conv-1' }));
  expect(isOk(started)).toBe(true);
  const turn = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
  h.agent.prompt.mockReturnValueOnce(turn.promise);
  return { h, rt, turn };
}

async function userTexts(rt: AcpRuntime): Promise<string[]> {
  const history = await rt.loadHistory('conv-1');
  if (!isOk(history)) return [];
  const active = rt.getSessionState('conv-1').transcript?.activeTurn;
  return [...history.data.turns, ...(active ? [active] : [])]
    .flatMap((turn) => turn.items)
    .filter((item) => item.kind === 'message' && item.role === 'user')
    .map((item) => (item as { text: string }).text);
}

describe('steering a running turn', () => {
  it('injects through _session/steering, records the message once and leaves the turn alone', async () => {
    const { h, rt, turn } = await launch();
    await rt.sendPrompt('conv-1', { text: 'work' });
    expect(rt.getSessionState('conv-1').supportsSteering).toBe(true);

    const steered = await rt.sendPrompt(
      'conv-1',
      { text: 'son durum ne?' },
      'steer',
      '8a7f8c2e-1d63-4a8e-9c2c-9f3a0f0a0001'
    );

    expect(steered).toEqual({ success: true, data: { queued: false, steered: true } });
    expect(h.agent.extMethod).toHaveBeenCalledWith('_session/steering', {
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'son durum ne?' }, nativeSubagentContextBlock()],
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    });
    expect(h.agent.cancel).not.toHaveBeenCalled();
    expect(h.agent.prompt).toHaveBeenCalledTimes(1);
    const state = rt.getSessionState('conv-1');
    expect(state.lifecycle).toBe('working');
    expect(state.queuedPrompts).toEqual([]);
    expect(await userTexts(rt)).toEqual(['work', 'son durum ne?']);

    turn.resolve({ stopReason: 'end_turn' });
    await waitForReady(rt);
    expect(h.agent.prompt).toHaveBeenCalledTimes(1);
    await rt.dispose();
  });

  it.each([
    [
      'promptRequired',
      async (h: Awaited<ReturnType<typeof launch>>['h']) =>
        h.agent.extMethod.mockResolvedValueOnce({ outcome: 'promptRequired' }),
    ],
    [
      'failed',
      async (h: Awaited<ReturnType<typeof launch>>['h']) =>
        h.agent.extMethod.mockResolvedValueOnce({ outcome: 'failed' }),
    ],
    [
      'a thrown request',
      async (h: Awaited<ReturnType<typeof launch>>['h']) =>
        h.agent.extMethod.mockRejectedValueOnce(new Error('boom')),
    ],
    [
      'queueRequired',
      async (h: Awaited<ReturnType<typeof launch>>['h']) =>
        h.agent.extMethod.mockResolvedValueOnce({
          outcome: 'queueRequired',
          queueReason: 'antigravity-orchestrator',
        }),
    ],
  ])(
    'cancels the running turn and sends immediately without queueing when steering answers with %s',
    async (_label, arrange) => {
      const { h, rt, turn } = await launch();
      await rt.sendPrompt('conv-1', { text: 'work' });
      await arrange(h);
      const nextTurn = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
      h.agent.prompt.mockReturnValueOnce(nextTurn.promise);
      h.agent.cancel.mockImplementationOnce(async () => {
        turn.resolve({ stopReason: 'cancelled' });
      });

      const result = await rt.sendPrompt('conv-1', { text: 'immediate steer' }, 'steer');

      expect(result).toEqual({ success: true, data: { queued: false } });
      expect(h.agent.cancel).toHaveBeenCalledTimes(1);
      expect(h.agent.prompt).toHaveBeenCalledTimes(2);
      expect(h.agent.prompt).toHaveBeenNthCalledWith(2, {
        sessionId: 'session-1',
        prompt: [{ type: 'text', text: 'immediate steer' }, nativeSubagentContextBlock()],
      });
      const state = rt.getSessionState('conv-1');
      expect(state.lifecycle).toBe('working');
      expect(state.queuedPrompts).toEqual([]);

      nextTurn.resolve({ stopReason: 'end_turn' });
      await waitForReady(rt);
      await rt.dispose();
    }
  );

  it('cancels and sends immediately when the agent does not advertise steering', async () => {
    const { h, rt, turn } = await launch({ advertise: false });
    await rt.sendPrompt('conv-1', { text: 'work' });
    expect(rt.getSessionState('conv-1').supportsSteering).toBeUndefined();

    const nextTurn = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
    h.agent.prompt.mockReturnValueOnce(nextTurn.promise);
    h.agent.cancel.mockImplementationOnce(async () => {
      turn.resolve({ stopReason: 'cancelled' });
    });

    const result = await rt.sendPrompt('conv-1', { text: 'steer now' }, 'steer');

    expect(result).toEqual({ success: true, data: { queued: false } });
    expect(h.agent.extMethod).not.toHaveBeenCalled();
    expect(h.agent.cancel).toHaveBeenCalledTimes(1);
    expect(rt.getSessionState('conv-1').queuedPrompts).toEqual([]);
    expect(h.agent.prompt).toHaveBeenCalledTimes(2);
    expect(h.agent.prompt).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'steer now' }, nativeSubagentContextBlock()],
    });

    nextTurn.resolve({ stopReason: 'end_turn' });
    await waitForReady(rt);
    await rt.dispose();
  });

  it('cancels and sends immediately even while a permission prompt is open', async () => {
    const { h, rt, turn } = await launch({ advertise: false });
    await rt.sendPrompt('conv-1', { text: 'work' });
    void h.client().requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'tool-1', title: 'Run a command', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await vi.waitFor(() => expect(rt.getSessionState('conv-1').pendingPermissions).toHaveLength(1));

    const nextTurn = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
    h.agent.prompt.mockReturnValueOnce(nextTurn.promise);
    h.agent.cancel.mockImplementationOnce(async () => {
      turn.resolve({ stopReason: 'cancelled' });
    });

    const result = await rt.sendPrompt('conv-1', { text: 'izin beklerken' }, 'steer');

    expect(result).toEqual({ success: true, data: { queued: false } });
    expect(h.agent.cancel).toHaveBeenCalledTimes(1);
    expect(rt.getSessionState('conv-1').pendingPermissions).toEqual([]);
    expect(rt.getSessionState('conv-1').queuedPrompts).toEqual([]);
    expect(h.agent.prompt).toHaveBeenCalledTimes(2);
    nextTurn.resolve({ stopReason: 'end_turn' });
    await waitForReady(rt);
    await rt.dispose();
  });

  it('starts a normal prompt when no turn is running', async () => {
    const { h, rt, turn } = await launch();
    turn.resolve({ stopReason: 'end_turn' });

    const result = await rt.sendPrompt('conv-1', { text: 'hello' }, 'steer');

    expect(result).toEqual({ success: true, data: { queued: false } });
    expect(h.agent.extMethod).not.toHaveBeenCalled();
    expect(h.agent.cancel).not.toHaveBeenCalled();
    expect(h.agent.prompt).toHaveBeenCalledTimes(1);
    await rt.dispose();
  });

  it('still queues when placement is explicitly "queue"', async () => {
    const { h, rt, turn } = await launch();
    await rt.sendPrompt('conv-1', { text: 'work' });

    const queued = await rt.sendPrompt('conv-1', { text: 'after turn' }, 'queue');

    expect(queued).toEqual({ success: true, data: { queued: true } });
    expect(h.agent.cancel).not.toHaveBeenCalled();
    expect(rt.getSessionState('conv-1').queuedPrompts.map((p) => p.text)).toEqual(['after turn']);

    h.agent.prompt.mockResolvedValueOnce({ stopReason: 'end_turn' });
    turn.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(2));
    await waitForReady(rt);
    await rt.dispose();
  });
});

async function waitForReady(rt: AcpRuntime): Promise<void> {
  await vi.waitFor(() => expect(rt.getSessionState('conv-1').lifecycle).toBe('ready'));
}
