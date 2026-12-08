import { hostRef } from '@orkestra/core/primitives/host/api';
import { runtimeHostUnavailable } from '@orkestra/core/services/runtime-broker/api';
import { err, ok } from '@orkestra/shared';
import type { LiveSource } from '@orkestra/wire/rpc';
import { encodeTopic } from '@orkestra/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { skillsContract } from '../api';
import { SkillTelemetryService } from './skill-telemetry';
import { createSkillsWireController } from './wire-controller';

const remoteHost = hostRef('remote', 'ssh-3');

describe('createSkillsWireController', () => {
  it('forwards skill procedures to the selected host and records install telemetry', async () => {
    const installSkill = vi.fn(async () => ok({ skills: [] }));
    const client = vi.fn(async () => ok({ agentConfig: { installSkill } }));
    const telemetry = new SkillTelemetryService();
    const controller = createSkillsWireController({ runtimes: { client } as never, telemetry });
    const skill = {
      id: 'review-code',
      skillMdContent: '# Review code',
      source: 'local' as const,
      version: '1.2.0',
    };

    await expect(controller.call('install', { host: remoteHost, skill })).resolves.toEqual(
      ok({ skills: [] })
    );

    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(installSkill).toHaveBeenCalledWith({ skill }, {});
    expect(telemetry.getSnapshot().events).toHaveLength(1);
    expect(telemetry.getSnapshot().events[0]).toMatchObject({
      skillId: 'review-code',
      trigger: 'install',
      status: 'ok',
    });
    expect(telemetry.getSnapshot().dispatches[0]?.version).toBe('1.2.0');
  });

  it('records project-scoped install telemetry using matched installed skill metadata', async () => {
    const installedSkill = {
      id: 'cloud-run-basics',
      installId: 'cloud-run-basics',
      displayName: 'Cloud Run Basics',
      description: 'Deploy to Cloud Run',
      source: 'google' as const,
      category: 'Cloud',
      group: 'cloud' as const,
      version: '2.0.1',
      frontmatter: { name: 'cloud-run-basics', description: 'Deploy to Cloud Run' },
      installed: true,
    };
    const installSkill = vi.fn(async () => ok({ skills: [installedSkill] }));
    const telemetry = new SkillTelemetryService();
    const controller = createSkillsWireController({
      runtimes: { client: async () => ok({ agentConfig: { installSkill } }) } as never,
      telemetry,
    });

    await expect(
      controller.call('install', {
        host: remoteHost,
        skill: {
          id: 'cloud-run-basics',
          skillMdContent: '# Cloud Run Basics',
          scope: 'project',
          projectPath: '/workspace/app',
        },
      })
    ).resolves.toEqual(ok({ skills: [installedSkill] }));

    expect(telemetry.getSnapshot().events[0]).toMatchObject({
      skillId: 'cloud-run-basics',
      skillName: 'Cloud Run Basics',
      category: 'Cloud',
      group: 'cloud',
      trigger: 'install',
      status: 'ok',
      detail: 'project:/workspace/app',
    });
    expect(telemetry.getSnapshot().dispatches[0]?.version).toBe('2.0.1');
  });

  it('does not record telemetry when install fails', async () => {
    const installSkill = vi.fn(async () =>
      err({ type: 'io' as const, message: 'permission denied' })
    );
    const telemetry = new SkillTelemetryService();
    const controller = createSkillsWireController({
      runtimes: { client: async () => ok({ agentConfig: { installSkill } }) } as never,
      telemetry,
    });

    const result = await controller.call('install', {
      host: remoteHost,
      skill: { id: 'gemini-api', skillMdContent: '# Gemini API' },
    });
    expect(result).toEqual(err({ type: 'io', message: 'permission denied' }));
    expect(telemetry.getSnapshot().totalCalls).toBe(0);
  });

  it('forwards installBatch, listProject, syncAgents, and create with telemetry recording', async () => {
    const installSkillsBatch = vi.fn(async () =>
      ok({ skills: [], installedCount: 1, failed: [{ id: 'broken-skill', message: 'bad' }] })
    );
    const listProjectSkills = vi.fn(async () => ok({ skills: [] }));
    const syncSkillAgents = vi.fn(async () => ok({ skills: [] }));
    const createSkill = vi.fn(async () => ok({ skills: [] }));
    const telemetry = new SkillTelemetryService();
    const controller = createSkillsWireController({
      runtimes: {
        client: async () =>
          ok({
            agentConfig: {
              installSkillsBatch,
              listProjectSkills,
              syncSkillAgents,
              createSkill,
            },
          }),
      } as never,
      telemetry,
    });

    await expect(
      controller.call('installBatch', {
        host: remoteHost,
        skills: [
          { id: 'gemini-api', skillMdContent: '# Gemini', group: 'gemini' },
          { id: 'broken-skill', skillMdContent: '# Broken' },
        ],
      })
    ).resolves.toEqual(
      ok({ skills: [], installedCount: 1, failed: [{ id: 'broken-skill', message: 'bad' }] })
    );

    await expect(
      controller.call('listProject', { host: remoteHost, projectPath: '/repo' })
    ).resolves.toEqual(ok({ skills: [] }));
    expect(listProjectSkills).toHaveBeenCalledWith({ projectPath: '/repo' }, {});

    await expect(
      controller.call('syncAgents', {
        host: remoteHost,
        name: 'gemini-api',
        agents: ['universal', 'claude'],
      })
    ).resolves.toEqual(ok({ skills: [] }));
    expect(syncSkillAgents).toHaveBeenCalledWith(
      { name: 'gemini-api', agents: ['universal', 'claude'] },
      {}
    );

    await expect(
      controller.call('create', {
        host: remoteHost,
        name: 'my-custom-skill',
        description: 'Custom skill',
      })
    ).resolves.toEqual(ok({ skills: [] }));

    expect(telemetry.getSnapshot().events.map((e) => e.skillId)).toEqual([
      'my-custom-skill',
      'gemini-api',
    ]);
    expect(
      telemetry.getSnapshot().events.every((e) => e.trigger === 'install' && e.status === 'ok')
    ).toBe(true);
  });

  it('exposes telemetry live model and recordActivity/clearActivity procedures', async () => {
    const controller = createSkillsWireController({
      runtimes: { client: vi.fn() } as never,
    });

    const recorded = await controller.call('recordActivity', {
      skillId: 'cloud-run-basics',
      skillName: 'Cloud Run Basics',
      trigger: 'dispatch',
      status: 'active',
      provider: 'claude',
    });
    expect(recorded).toMatchObject({
      success: true,
      data: {
        event: {
          skillId: 'cloud-run-basics',
          group: 'cloud',
          trigger: 'dispatch',
          status: 'active',
        },
        snapshot: {
          totalCalls: 1,
          activeCount: 1,
        },
      },
    });

    const topic = encodeTopic(skillsContract.telemetry.states.snapshot.id, undefined);
    const lease = controller.acquireLive(topic);
    const source = await lease?.ready();
    expect(source).toBeDefined();
    const snap = await source?.snapshot();
    expect((snap?.data as { totalCalls: number } | undefined)?.totalCalls).toBe(1);

    const cleared = await controller.call('clearActivity', undefined);
    expect(cleared).toMatchObject({
      success: true,
      data: {
        snapshot: {
          totalCalls: 0,
          activeCount: 0,
          events: [],
        },
      },
    });

    await lease?.release();
  });

  it('propagates runtime resolution errors without recording telemetry', async () => {
    const resolveError = runtimeHostUnavailable(remoteHost, 'host offline');
    const telemetry = new SkillTelemetryService();
    const controller = createSkillsWireController({
      runtimes: { client: async () => err(resolveError) } as never,
      telemetry,
    });

    await expect(
      controller.call('listProject', { host: remoteHost, projectPath: '/repo' })
    ).resolves.toEqual(err(resolveError));
    await expect(
      controller.call('syncAgents', {
        host: remoteHost,
        name: 'gemini-api',
        agents: ['universal'],
      })
    ).resolves.toEqual(err(resolveError));
    await expect(
      controller.call('installBatch', {
        host: remoteHost,
        skills: [{ id: 'gemini-api', skillMdContent: '# Gemini' }],
      })
    ).resolves.toEqual(err(resolveError));

    expect(telemetry.getSnapshot().totalCalls).toBe(0);
  });

  it('resolves the host for the installed-skills model', async () => {
    const source = liveSource([]);
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const controller = createSkillsWireController({
      runtimes: {
        client: async () => ok({ agentConfig: { skills: { state } } }),
      } as never,
    });
    const topic = encodeTopic(skillsContract.installed.states.list.id, { host: remoteHost });

    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).resolves.toBe(source);
    expect(state).toHaveBeenCalledWith(undefined, 'list');

    await lease?.release();
  });

  it('returns sanitized installed skills for remote clients and falls back to [] on error', async () => {
    const installed = [
      {
        id: 'cloud-run-basics',
        displayName: 'Cloud Run Basics',
        description: 'Deploy apps to Cloud Run',
        group: 'cloud',
        installed: true,
        localPath: '/Users/secret/.gemini/skills/cloud-run-basics',
        projectPath: '/Users/secret/project',
        frontmatter: { name: 'cloud-run-basics', description: 'Deploy apps' },
      },
      {
        id: 'not-installed',
        displayName: 'Skipped',
        description: 'Should not appear',
        installed: false,
        frontmatter: { name: 'not-installed', description: 'Skipped' },
      },
    ];
    const controller = createSkillsWireController({
      runtimes: {
        client: async () =>
          ok({
            agentConfig: {
              skills: {
                state: () => ({
                  snapshot: async () => ({ generation: 1, sequence: 1, timestamp: 1, data: installed }),
                }),
              },
            },
          }),
      } as never,
    });

    const result = await controller.call('listRemoteInstalled', undefined);
    expect(result).toEqual([
      {
        id: 'cloud-run-basics',
        name: 'Cloud Run Basics',
        description: 'Deploy apps to Cloud Run',
        group: 'cloud',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('/Users/secret');

    const failingController = createSkillsWireController({
      runtimes: {
        client: async () => err(runtimeHostUnavailable(remoteHost, 'offline')),
      } as never,
    });
    await expect(failingController.call('listRemoteInstalled', undefined)).resolves.toEqual([]);
  });
});

function liveSource(data: unknown): LiveSource {
  return {
    snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data }),
    subscribe: () => () => {},
  };
}
