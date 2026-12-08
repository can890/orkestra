import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@core/primitives/agents/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';
import { agentNotificationInputFromEvent, notificationMapping } from './agent-status-mapping';
import {
  isBackgroundWorkerConversationTitle,
  publishAgentNotification,
} from './agent-status-producer';

function event(overrides: Partial<AgentEvent> = {}): AgentEvent {
  return {
    type: 'notification',
    providerId: 'codex',
    projectId: 'project-1',
    taskId: 'task-1',
    conversationId: 'conv-1',
    timestamp: 123,
    payload: { notificationType: 'permission_prompt' },
    ...overrides,
  };
}

function createMockDb(options: { conversationTitle?: string | null; taskName?: string | null }): AppDb {
  return {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            if (table === tasks) {
              return options.taskName != null ? [{ name: options.taskName }] : [];
            }
            return options.conversationTitle != null ? [{ title: options.conversationTitle }] : [];
          }),
        })),
      })),
    })),
  } as unknown as AppDb;
}

describe('agent status notification producer', () => {
  it('maps attention events to silent agent-attention notifications', () => {
    const input = agentNotificationInputFromEvent(event(), 'Codex', 'Fix tests');

    expect(input).toEqual({
      kind: 'agent-attention',
      groupKey: 'conversation:conv-1',
      dedupeKey: 'conv-1:notification:123',
      title: 'Codex - Fix tests',
      body: 'Your agent is waiting for input',
      sound: null,
      target: {
        kind: 'task',
        projectId: 'project-1',
        taskId: 'task-1',
        conversationId: 'conv-1',
      },
      source: {
        kind: 'conversation',
        projectId: 'project-1',
        taskId: 'task-1',
        conversationId: 'conv-1',
      },
    });
  });

  it('maps stop events to completion notifications with task_complete sound', () => {
    const input = agentNotificationInputFromEvent(
      event({ type: 'stop', payload: {} }),
      'Claude',
      null
    );

    expect(input).toMatchObject({
      kind: 'agent-complete',
      title: 'Claude',
      body: 'Your agent has finished working',
      sound: 'task_complete',
      source: {
        kind: 'conversation',
        projectId: 'project-1',
        taskId: 'task-1',
        conversationId: 'conv-1',
      },
    });
  });

  it('ignores non-attention notification events', () => {
    expect(
      notificationMapping(event({ payload: { notificationType: 'auth_success' } }))
    ).toBeNull();
  });

  it('detects internal background worker conversation titles', () => {
    expect(isBackgroundWorkerConversationTitle('⚡ İşçi: Bildirim sesi')).toBe(true);
    expect(isBackgroundWorkerConversationTitle('  ⚡ İşçi 1')).toBe(true);
    expect(isBackgroundWorkerConversationTitle('🔍 Müfettiş: Doğrulama')).toBe(true);
    expect(isBackgroundWorkerConversationTitle('📝 Yazman: Özet')).toBe(true);
    expect(isBackgroundWorkerConversationTitle('🎼 Orkestra Planı')).toBe(true);

    expect(isBackgroundWorkerConversationTitle('Ana sohbet')).toBe(false);
    expect(isBackgroundWorkerConversationTitle('Fix notification sound')).toBe(false);
    expect(isBackgroundWorkerConversationTitle('')).toBe(false);
    expect(isBackgroundWorkerConversationTitle(null)).toBe(false);
    expect(isBackgroundWorkerConversationTitle(undefined)).toBe(false);
  });

  it('suppresses stop notifications for internal background worker conversations', async () => {
    const service = { publish: vi.fn(() => 'notif-1') };
    const db = createMockDb({
      conversationTitle: '⚡ İşçi: Alt görev',
      taskName: 'Main task',
    });

    const result = await publishAgentNotification(
      service,
      event({ type: 'stop', payload: {} }),
      db,
      () => 'Codex'
    );

    expect(result).toBeNull();
    expect(service.publish).not.toHaveBeenCalled();
  });

  it('publishes stop notifications with task_complete sound for regular user conversations', async () => {
    const service = { publish: vi.fn(() => 'notif-2') };
    const db = createMockDb({
      conversationTitle: 'Bildirim sesi düzeltmesi',
      taskName: 'Fix sounds',
    });

    const result = await publishAgentNotification(
      service,
      event({ type: 'stop', payload: {} }),
      db,
      () => 'Codex'
    );

    expect(result).toBe('notif-2');
    expect(service.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'agent-complete',
        title: 'Codex - Fix sounds',
        sound: 'task_complete',
      })
    );
  });

  it('publishes normally when no conversation row is found or db is a partial mock', async () => {
    const service = { publish: vi.fn(() => 'notif-3') };
    const result = await publishAgentNotification(
      service,
      event({ type: 'stop', payload: {} }),
      {} as AppDb,
      () => 'Codex'
    );

    expect(result).toBe('notif-3');
    expect(service.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'agent-complete',
        title: 'Codex',
        sound: 'task_complete',
      })
    );
  });
});
