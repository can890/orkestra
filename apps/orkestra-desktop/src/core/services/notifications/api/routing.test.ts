import { describe, expect, it } from 'vitest';
import { defaultRoutingPolicy, type NotificationRoutingSettings } from './routing';
import type { AppNotification } from './schemas';

const baseNotification: AppNotification = {
  id: 'n-1',
  kind: 'agent-complete',
  groupKey: 'conversation:1',
  title: 'Agent',
  body: 'Your agent has finished working',
  target: { kind: 'task', projectId: 'project-1', taskId: 'task-1', conversationId: 'conv-1' },
  source: {
    kind: 'conversation',
    projectId: 'project-1',
    taskId: 'task-1',
    conversationId: 'conv-1',
  },
  sound: 'task_complete',
  count: 1,
  createdAt: 1,
  readAt: null,
};

const settings: NotificationRoutingSettings = {
  enabled: true,
  sound: true,
  osNotifications: true,
  soundFocusMode: 'always',
};

describe('defaultRoutingPolicy', () => {
  it('routes system notifications when unfocused and sound for agent-complete task_complete', () => {
    expect(defaultRoutingPolicy(baseNotification, { appFocused: false, settings })).toEqual({
      system: true,
      sound: true,
    });
    expect(defaultRoutingPolicy(baseNotification, { appFocused: true, settings })).toEqual({
      system: false,
      sound: true,
    });
  });

  it('honors disabled settings and focused-only sound mode', () => {
    expect(
      defaultRoutingPolicy(baseNotification, {
        appFocused: true,
        settings: { ...settings, soundFocusMode: 'unfocused' },
      })
    ).toEqual({ system: false, sound: false });

    expect(
      defaultRoutingPolicy(baseNotification, {
        appFocused: false,
        settings: { ...settings, sound: false },
      })
    ).toEqual({ system: true, sound: false });

    expect(
      defaultRoutingPolicy(baseNotification, {
        appFocused: false,
        settings: { ...settings, enabled: false },
      })
    ).toEqual({ system: false, sound: false });
  });

  it('never routes sound for agent-attention or workflow-question notifications', () => {
    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'agent-attention',
          body: 'Waiting for input',
          sound: 'needs_attention',
        },
        { appFocused: false, settings }
      )
    ).toEqual({ system: true, sound: false });

    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'agent-attention',
          body: 'Waiting for input',
          sound: null,
        },
        { appFocused: true, settings }
      )
    ).toEqual({ system: false, sound: false });

    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'workflow-question',
          sound: 'needs_attention',
          target: { kind: 'none' },
          source: { kind: 'app' },
        },
        { appFocused: false, settings }
      )
    ).toEqual({ system: true, sound: false });
  });

  it('keeps non-urgent update notifications feed-only', () => {
    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'update-available',
          sound: null,
          target: { kind: 'update', version: '1.2.3' },
          source: { kind: 'app' },
        },
        { appFocused: false, settings }
      )
    ).toEqual({ system: false, sound: false });

    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'update-error',
          sound: null,
          target: { kind: 'update' },
          source: { kind: 'app' },
        },
        { appFocused: false, settings }
      )
    ).toEqual({ system: false, sound: false });
  });

  it('routes Hey Sovra proactive task completion and error notifications cleanly', () => {
    // Sesli duyuru kapalıysa (sound: task_complete) bildirim sesi çalar; odak dışındaysa OS bildirimi de çıkar.
    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'hey-sovra-task-complete',
          sound: 'task_complete',
        },
        { appFocused: false, settings }
      )
    ).toEqual({ system: true, sound: true });

    // Sesli duyuru zaten çalındıysa (sound: null) çift ses çıkmaması için bildirim sesi susturulur.
    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'hey-sovra-task-complete',
          sound: null,
        },
        { appFocused: false, settings }
      )
    ).toEqual({ system: true, sound: false });

    // Görev hatasında da (hey-sovra-task-error) ses ve OS bildirimi yönlendirilir.
    expect(
      defaultRoutingPolicy(
        {
          ...baseNotification,
          kind: 'hey-sovra-task-error',
          sound: 'needs_attention',
        },
        { appFocused: true, settings }
      )
    ).toEqual({ system: false, sound: true });
  });
});
