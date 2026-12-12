import { describe, expect, it } from 'vitest';
import {
  resolveDefaultPermissionForProvider,
  resolveEffectiveDefaultPermissionMode,
} from '@core/features/conversations/api/default-permission-mode';
import { resolveServerAcpPermissionDefaults } from '../api/node/default-permission-from-db';

function makeMockDb(tasksJson: string | null) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (tasksJson !== null ? [{ value: tasksJson }] : []),
        }),
      }),
    }),
  } as unknown as Parameters<typeof resolveServerAcpPermissionDefaults>[0];
}

describe('resolveDefaultPermissionForProvider & resolveServerAcpPermissionDefaults', () => {
  it('resolves provider-specific bypass modeIds across all major providers', () => {
    expect(resolveDefaultPermissionForProvider('antigravity', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'auto',
    });
    expect(resolveDefaultPermissionForProvider('claude', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'bypassPermissions',
    });
    expect(resolveDefaultPermissionForProvider('glm', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'bypassPermissions',
    });
    expect(resolveDefaultPermissionForProvider('codex', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'full-access',
    });
    expect(resolveDefaultPermissionForProvider('grok', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'always-approve',
    });
    expect(resolveDefaultPermissionForProvider('kimi', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'yolo',
    });
    expect(resolveDefaultPermissionForProvider('hermes', 'bypass')).toEqual({
      autoApprove: true,
      modeId: 'yolo',
    });
    expect(resolveDefaultPermissionForProvider('opencode', 'bypass')).toEqual({
      autoApprove: true,
      modeId: undefined,
    });
  });

  it('interprets autoApproveByDefault=true as bypass when defaultPermissionMode is unset', () => {
    expect(resolveEffectiveDefaultPermissionMode({ autoApproveByDefault: true })).toBe('bypass');
    expect(
      resolveEffectiveDefaultPermissionMode({
        autoApproveByDefault: true,
        defaultPermissionMode: 'plan',
      })
    ).toBe('plan');
    expect(resolveEffectiveDefaultPermissionMode(null)).toBe('default');
  });

  it('applies host tasks.autoApproveByDefault when mobile omits modeId and autoApprove', async () => {
    const db = makeMockDb(JSON.stringify({ autoApproveByDefault: true }));
    expect(await resolveServerAcpPermissionDefaults(db, 'antigravity', {})).toEqual({
      autoApprove: true,
      modeId: 'auto',
    });
    expect(await resolveServerAcpPermissionDefaults(db, 'claude', {})).toEqual({
      autoApprove: true,
      modeId: 'bypassPermissions',
    });
    expect(await resolveServerAcpPermissionDefaults(db, 'kimi', {})).toEqual({
      autoApprove: true,
      modeId: 'yolo',
    });
    expect(await resolveServerAcpPermissionDefaults(db, 'grok', {})).toEqual({
      autoApprove: true,
      modeId: 'always-approve',
    });
  });

  it('keeps empty defaults when app_settings.tasks has no bypass override', async () => {
    const db = makeMockDb(null);
    expect(await resolveServerAcpPermissionDefaults(db, 'antigravity', {})).toEqual({});
  });

  it('fills provider bypass modeId when autoApprove=true is passed without modeId', async () => {
    const db = makeMockDb(null);
    expect(
      await resolveServerAcpPermissionDefaults(db, 'antigravity', { autoApprove: true })
    ).toEqual({ autoApprove: true, modeId: 'auto' });
    expect(await resolveServerAcpPermissionDefaults(db, 'kimi', { autoApprove: true })).toEqual({
      autoApprove: true,
      modeId: 'yolo',
    });
  });

  it('preserves explicit modeId without reading app_settings', async () => {
    const db = makeMockDb(JSON.stringify({ autoApproveByDefault: true }));
    expect(
      await resolveServerAcpPermissionDefaults(db, 'antigravity', {
        modeId: 'plan',
        autoApprove: false,
      })
    ).toEqual({ modeId: 'plan', autoApprove: false });
  });
});
