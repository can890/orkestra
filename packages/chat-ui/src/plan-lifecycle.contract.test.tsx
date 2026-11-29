import { DEFAULT_THEME } from '@core/theme';
import { expect, it } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';

function turnWithPlan(id: string, seq: number): TranscriptTurn {
  return {
    id,
    seq,
    initiator: 'user',
    items: [
      { kind: 'message', id: id + '-prompt', seq: 0, role: 'user', text: id },
      {
        kind: 'create-plan-tool-call',
        id: id + '-plan',
        seq: 1,
        toolCallId: id + '-plan',
        planId: 'session-plan',
        title: 'Plan updated',
        status: 'running',
        entries: [
          { id: 'first', content: id + ' first', status: 'completed', priority: 'high' },
          { id: 'next', content: id + ' next', status: 'in_progress', priority: 'medium' },
        ],
      },
    ],
  };
}

it.each([false, true])(
  'compact=%s only animates the active turn plan when a user follows up mid-step',
  async (compactPlan) => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    state.displayPolicy.set({ compactPlan });
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;';
    document.body.appendChild(host);
    const view = createChatView({ context, state, parent: host });
    const live = () => host.querySelectorAll('[aria-label="devam ediyor"]').length;
    const ended = () =>
      host.querySelectorAll('[aria-label="Tur bitti, adımın sonucu bildirilmedi"]').length;

    try {
      state.transcript.activeTurn.set(turnWithPlan('first', 0), 'generating');
      await expect.poll(live).toBe(1);

      state.transcript.activeTurn.commit('done');
      state.transcript.activeTurn.set(turnWithPlan('follow-up', 1), 'generating');
      await expect.poll(ended).toBe(1);
      await expect.poll(live).toBe(1);

      state.transcript.activeTurn.commit('cancelled');
      await expect.poll(ended).toBe(2);
      await expect.poll(live).toBe(0);
      expect(host.querySelectorAll('[aria-label="tamamlandı"]')).toHaveLength(compactPlan ? 0 : 2);

      state.transcript.history.seed([turnWithPlan('replayed', 0)]);
      await expect.poll(ended).toBe(1);
      expect(live()).toBe(0);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  }
);
