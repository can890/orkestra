import { LOCAL_HOST_REF, type HostRef } from '@orkestra/core/primitives/host/api';
import { err, ok, type Result } from '@orkestra/shared';
import type { LiveModelProvider, LiveSource } from '@orkestra/wire/rpc';
import { createController, type CallMeta, type Controller } from '@orkestra/wire/rpc';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { skillsContract } from '../api';
import {
  throwSkillsRuntimeResolveError,
  type SkillsHostRuntimesClient as HostRuntimesClient,
  type SkillsRuntimeBroker,
  type SkillsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';
import { SkillTelemetryService } from './skill-telemetry';

export type CreateSkillsWireControllerOptions = Readonly<{
  runtimes: SkillsRuntimeBroker;
  userDataDir?: string;
  telemetry?: SkillTelemetryService;
}>;

export function createSkillsWireController(options: CreateSkillsWireControllerOptions): Controller {
  const telemetry =
    options.telemetry ?? new SkillTelemetryService({ userDataDir: options.userDataDir });

  return createController(skillsContract, {
    listRemoteInstalled: async () => {
      try {
        const runtime = await options.runtimes.client(LOCAL_HOST_REF);
        if (!runtime.success) return [];
        const snapshot = await runtime.data.agentConfig.skills.state(undefined, 'list').snapshot();
        const skills = snapshot?.data;
        if (!Array.isArray(skills)) return [];
        return skills
          .filter((skill) => skill.installed !== false)
          .map((skill) => ({
            id: skill.id,
            name: skill.displayName || skill.frontmatter?.name || skill.id,
            ...(skill.description ? { description: skill.description } : {}),
            ...(skill.group ? { group: skill.group } : {}),
          }));
      } catch {
        return [];
      }
    },
    installed: createInstalledModelProvider(options.runtimes),
    telemetry: telemetry.asLiveModelProvider(),
    install: async (input, meta) => {
      const result = await withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.installSkill(withoutHost(input), callOptions(meta))
      );
      if (result.success) {
        const matched = result.data.skills.find(
          (skill) =>
            skill.id === input.skill.id ||
            (input.skill.installId !== undefined && skill.installId === input.skill.installId)
        );
        telemetry.recordEvent({
          skillId: input.skill.id,
          skillName: matched?.displayName || input.skill.id,
          category: input.skill.category ?? matched?.category,
          group: input.skill.group ?? matched?.group,
          repoPath: input.skill.repoPath ?? matched?.repoPath,
          version: input.skill.version ?? matched?.version,
          status: 'ok',
          trigger: 'install',
          detail: formatInstallDetail(input.skill.scope, input.skill.projectPath),
        });
      }
      return result;
    },
    installBatch: async (input, meta) => {
      const result = await withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.installSkillsBatch(withoutHost(input), callOptions(meta))
      );
      if (result.success) {
        const failedIds = new Set(result.data.failed.map((item) => item.id));
        for (const skill of input.skills) {
          if (failedIds.has(skill.id)) continue;
          const matched = result.data.skills.find(
            (installed) =>
              installed.id === skill.id ||
              (skill.installId !== undefined && installed.installId === skill.installId)
          );
          telemetry.recordEvent({
            skillId: skill.id,
            skillName: matched?.displayName || skill.id,
            category: skill.category ?? matched?.category,
            group: skill.group ?? matched?.group,
            repoPath: skill.repoPath ?? matched?.repoPath,
            version: skill.version ?? matched?.version,
            status: 'ok',
            trigger: 'install',
            detail: formatInstallDetail(skill.scope, skill.projectPath),
          });
        }
      }
      return result;
    },
    listProject: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.listProjectSkills(withoutHost(input), callOptions(meta))
      ),
    syncAgents: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.syncSkillAgents(withoutHost(input), callOptions(meta))
      ),
    remove: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.removeSkill(withoutHost(input), callOptions(meta))
      ),
    create: async (input, meta) => {
      const result = await withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.createSkill(withoutHost(input), callOptions(meta))
      );
      if (result.success) {
        const matched = result.data.skills.find((skill) => skill.id === input.name);
        telemetry.recordEvent({
          skillId: input.name,
          skillName: matched?.displayName || input.name,
          category: matched?.category,
          group: matched?.group,
          version: matched?.version,
          status: 'ok',
          trigger: 'install',
          detail: formatInstallDetail(input.scope, input.projectPath),
        });
      }
      return result;
    },
    recordActivity: async (input) => {
      const event = telemetry.recordEvent(input);
      return ok({ event, snapshot: telemetry.getSnapshot() });
    },
    clearActivity: async () => {
      const snapshot = telemetry.clearHistory();
      return ok({ snapshot });
    },
  });
}

function formatInstallDetail(scope?: string, projectPath?: string): string {
  if (scope === 'project' && projectPath) return `project:${projectPath}`;
  return scope ?? 'global';
}

function createInstalledModelProvider(
  runtimes: SkillsRuntimeBroker
): LiveModelProvider<typeof skillsContract.installed> {
  return forwardLiveModel(skillsContract.installed, (key, name) =>
    resolveRuntimeSource(runtimes, key.host, (runtime) =>
      runtime.agentConfig.skills.state(undefined, name).asLiveSource()
    )
  );
}

async function withAgentConfigResult<T, E>(
  runtimes: SkillsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient['agentConfig']) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return await work(runtime.data.agentConfig);
}

async function resolveRuntimeSource(
  runtimes: SkillsRuntimeBroker,
  host: HostRef,
  source: (client: HostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) throwSkillsRuntimeResolveError(runtime.error);
  return source(runtime.data);
}

function withoutHost<T extends { host: HostRef }>(input: T): Omit<T, 'host'> {
  const { host: _, ...rest } = input;
  return rest;
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}
