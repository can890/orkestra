import {
  LOCAL_HOST_REF,
  sshConnectionIdOf,
  type HostRef,
} from '@orkestra/core/primitives/host/api';
import {
  adoptMainMachineAsWorkSlot,
  closeColabWorkspace,
  dismissColabWorkSlot,
  getPrimaryColabWorkspaceId,
  isMainSharedAsWork,
  listColabWorkSlots,
  listColabWorkspaceJobs,
  setDefaultColabWorkSlot,
  setMainSharedAsWork,
  ensureColabAutoScaleReaperRunning,
  ensureColabQwenReady,
  getColabQwenStatus,
  reapIdleColabAutoScaledSlots,
  refreshColabMainHardware,
  refreshColabQwenStatus,
  getColabWorkSlotStatus,
  refreshColabWorkSlots,
  refreshColabWorkSlotsHardware,
  returnWorkMachineToMain,
  startColabAiEngine,
  startColabComputeVm,
  startColabWorkSlot,
  stopColabWorkSlot,
  type ColabQwenStatus,
  type ColabWorkSlotStatus,
  stopColabAiEngine,
  stopColabQwenRuntime,
  updateColabComputeConfig,
} from '@orkestra/plugins/agents';
import type { AgentProviderId } from '@orkestra/plugins/agents/types';
import { assignMainMachineToMedia, getMediaStudioPreset } from '@orkestra/plugins/media-studio';
import { err, ok, type Result } from '@orkestra/shared';
import type { LiveModelProvider, LiveSource } from '@orkestra/wire/rpc';
import { createController, type CallMeta, type Controller } from '@orkestra/wire/rpc';
import type { AgentOperations } from '@core/features/agents/node/controller';
import {
  agentSupportsAcp,
  type AgentMetadata,
  type AgentPayload,
} from '@core/primitives/agents/api';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { agentsContract, type RemoteAgentCatalogItem } from '../api';
import {
  throwAgentsRuntimeResolveError,
  type AgentsDependencyId as DependencyId,
  type AgentsHostRuntimesClient as HostRuntimesClient,
  type AgentsRuntimeBroker,
  type AgentsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';

export type CreateAgentsWireControllerOptions = Readonly<{
  operations: AgentOperations;
  runtimes: AgentsRuntimeBroker;
}>;

export function createAgentsWireController(options: CreateAgentsWireControllerOptions): Controller {
  const agentOperations = options.operations;
  return createController(agentsContract, {
    listMetadata: () => agentOperations.listMetadata(),
    listRemoteCatalog: () => buildRemoteAgentCatalog(agentOperations, options.runtimes),
    list: ({ host }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.list(sshConnectionIdOf(host), runtime.hostDependencies)
      ),
    get: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.get(id, sshConnectionIdOf(host), runtime.hostDependencies)
      ),
    listAgentInstallationStatus: ({ host }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.listAgentInstallationStatus(
          sshConnectionIdOf(host),
          runtime.hostDependencies
        )
      ),
    install: {
      run: async ({ host, id, method, elevate }, context) => {
        const runtime = await options.runtimes.client(host);
        if (!runtime.success) return err(runtime.error);
        return await agentOperations.install(
          id as AgentProviderId,
          sshConnectionIdOf(host),
          method,
          elevate,
          runtime.data.hostDependencies,
          context
        );
      },
      toError: toAgentOperationError,
    },
    update: {
      run: async ({ host, id, method, elevate }, context) => {
        const runtime = await options.runtimes.client(host);
        if (!runtime.success) return err(runtime.error);
        return await agentOperations.update(
          id as AgentProviderId,
          sshConnectionIdOf(host),
          method,
          elevate,
          runtime.data.hostDependencies,
          context
        );
      },
      toError: toAgentOperationError,
    },
    uninstall: ({ host, id, method }) =>
      withHostRuntime(options.runtimes, host, () =>
        agentOperations.uninstall(id as AgentProviderId, sshConnectionIdOf(host), method)
      ),
    getDefaultSettings: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, () => agentOperations.getDefaultSettings(id)),
    getSettings: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, () => agentOperations.getSettings(id)),
    updateSettings: ({ host, id, config }) =>
      withHostRuntime(options.runtimes, host, () => agentOperations.updateSettings(id, config)),
    setUsedInstallation: ({ host, id, selection }) =>
      withHostResult(options.runtimes, host, (runtime) =>
        agentOperations.setUsedInstallation(
          id as DependencyId,
          sshConnectionIdOf(host),
          selection,
          runtime.hostDependencies
        )
      ),
    resolveInstallation: ({ host, id, selection }) =>
      withHostResult(options.runtimes, host, (runtime) =>
        agentOperations.resolveInstallation(
          id as DependencyId,
          selection,
          sshConnectionIdOf(host),
          runtime.hostDependencies
        )
      ),
    refreshLatestVersion: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, () =>
        agentOperations.refreshLatestVersion(id as DependencyId, sshConnectionIdOf(host))
      ),
    probeAll: ({ host }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.probeAll(sshConnectionIdOf(host), runtime.hostDependencies)
      ),

    auth: createAuthModelProvider(options.runtimes),
    accountUsage: ({ host, providerId }, meta) =>
      withHostRuntime(options.runtimes, host, async (runtime) => {
        const settings = await agentOperations.getSettings(providerId);
        return runtime.agentConfig.accountUsage(
          { providerId, env: settings.value.env },
          callOptions(meta)
        );
      }),
    hooksStatus: ({ host, providerId }, meta) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        runtime.agentConfig.hooksStatus({ providerId }, callOptions(meta))
      ),
    startLogin: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.startLogin(withoutHost(input), callOptions(meta))
      ),
    cancelLogin: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.cancelLogin(withoutHost(input), callOptions(meta))
      ),
    sendLoginInput: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.sendLoginInput(withoutHost(input), callOptions(meta))
      ),
    resizeLogin: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.resizeLogin(withoutHost(input), callOptions(meta))
      ),
    markUrlHandled: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.markUrlHandled(withoutHost(input), callOptions(meta))
      ),
    refreshAuthStatus: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.refreshAuthStatus(withoutHost(input), callOptions(meta))
      ),
    loginOutput: async ({ host, providerId }) =>
      resolveRuntimeSource(options.runtimes, host, (runtime) =>
        runtime.agentConfig.loginOutput.handle({ providerId }).asLiveSource()
      ),
    colabQwenStatus: async (input) => {
      if (input?.refresh) {
        await Promise.all([
          refreshColabQwenStatus(),
          refreshColabWorkSlots().catch(() => null),
          refreshColabMainHardware().catch(() => null),
          refreshColabWorkSlotsHardware().catch(() => null),
          reapIdleColabAutoScaledSlots().catch(() => null),
        ]);
        return withWorkSlot(getColabQwenStatus());
      }
      if (input?.refreshHardware) {
        await Promise.all([
          refreshColabMainHardware({ force: true }).catch(() => null),
          refreshColabWorkSlotsHardware({ force: true }).catch(() => null),
        ]);
        return withWorkSlot(getColabQwenStatus());
      }
      return withWorkSlot(getColabQwenStatus());
    },
    colabQwenStart: async (input) => {
      void ensureColabQwenReady({
        ...(input?.variant ? { variant: input.variant } : {}),
        ...(input?.family ? { family: input.family } : {}),
        ...(input?.gpu ? { gpu: input.gpu } : {}),
        ...(input?.account ? { account: input.account } : {}),
      }).catch(() => undefined);
      return withWorkSlot(getColabQwenStatus());
    },
    colabQwenStop: async () => withFreshAccounts(await stopColabQwenRuntime()),
    colabAiStop: async () => withWorkSlot(await stopColabAiEngine()),
    colabAiStart: async (input) => {
      void startColabAiEngine({
        ...(input?.variant ? { variant: input.variant } : {}),
        ...(input?.family ? { family: input.family } : {}),
      }).catch(() => undefined);
      return withWorkSlot(getColabQwenStatus());
    },
    colabComputeStart: async (input) => {
      void startColabComputeVm({
        ...(input?.gpu ? { gpu: input.gpu } : {}),
        ...(input?.account ? { account: input.account } : {}),
      }).catch(() => undefined);
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkStart: async (input) => {
      void startColabWorkSlot({
        machine: input.gpu,
        ...(input.account ? { account: input.account } : {}),
        ...(input.slotId ? { slotId: input.slotId } : {}),
        ...(input.add ? { add: true } : {}),
      }).catch(() => undefined);
      // Açılış arka planda sürer; yeni alanın "açılıyor" satırı hemen görünsün.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkClose: async (input) => {
      const res = await closeColabWorkspace(input.slotId, {
        ...(input.moveJobsTo ? { moveJobsTo: input.moveJobsTo } : {}),
      });
      return {
        status: await withFreshAccounts(getColabQwenStatus()),
        moved: res.moved,
        failed: res.failed,
        movedTo: res.movedTo,
      };
    },
    colabWorkSetDefault: async (input) => {
      setDefaultColabWorkSlot(input.slotId);
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkDismiss: async (input) => {
      dismissColabWorkSlot(input.slotId);
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkspaceJobs: async () => listColabWorkspaceJobs(),
    colabWorkToMain: async () => {
      returnWorkMachineToMain();
      return withFreshAccounts(getColabQwenStatus());
    },
    colabAssignMedia: async (input) => {
      const preset = input?.presetId ? getMediaStudioPreset(input.presetId) : undefined;
      if (input?.presetId && !preset) {
        throw new Error(`Bilinmeyen model: ${input.presetId}`);
      }
      await assignMainMachineToMedia(preset ? { presetId: preset.id } : {});
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkAdopt: async (input) => {
      await adoptMainMachineAsWorkSlot({ stopAi: input?.stopAi === true });
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkShareMain: async (input) => {
      if (!setMainSharedAsWork(input.shared)) {
        throw new Error('Yapay zekâ makinesi kapalı; ortak kullanılamaz.');
      }
      return withWorkSlot(getColabQwenStatus());
    },
    colabWorkStop: async () => {
      await stopColabWorkSlot();
      return withFreshAccounts(getColabQwenStatus());
    },
    colabComputeConfig: async (input) => withWorkSlot(await updateColabComputeConfig(input)),
  });
}

function createAuthModelProvider(
  runtimes: AgentsRuntimeBroker
): LiveModelProvider<typeof agentsContract.auth> {
  return forwardLiveModel(agentsContract.auth, (key, name) =>
    resolveRuntimeSource(runtimes, key.host, (runtime) =>
      runtime.agentConfig.agents.state(undefined, name).asLiveSource()
    )
  );
}

async function withHostRuntime<T>(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient) => Promise<T> | T
): Promise<Result<T, RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return ok(await work(runtime.data));
}

async function withHostResult<T, E>(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return work(runtime.data);
}

async function withAgentConfigResult<T, E>(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient['agentConfig']) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return await work(runtime.data.agentConfig);
}

async function resolveRuntimeSource(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  source: (client: HostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) throwAgentsRuntimeResolveError(runtime.error);
  return source(runtime.data);
}

function withoutHost<T extends { host: HostRef }>(input: T): Omit<T, 'host'> {
  const { host: _, ...rest } = input;
  return rest;
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}

function toAgentOperationError(error: unknown) {
  return {
    type: 'command-failed' as const,
    message: error instanceof Error ? error.message : String(error),
    output: '',
  };
}

function toRemoteCatalogItem(
  agent: Pick<AgentMetadata, 'id' | 'name' | 'capabilities'>,
  installed: boolean
): RemoteAgentCatalogItem {
  const models: RemoteAgentCatalogItem['models'] =
    agent.capabilities?.models?.kind === 'selectable'
      ? Object.entries(agent.capabilities.models.modelOptions).map(([id, option]) => ({
          id,
          name: option.name,
          ...(option.description !== undefined ? { description: option.description } : {}),
          ...(option.modelFeatures?.intelligence !== undefined
            ? { intelligence: option.modelFeatures.intelligence }
            : {}),
          ...(option.modelFeatures?.speed !== undefined
            ? { speed: option.modelFeatures.speed }
            : {}),
        }))
      : [];

  return {
    id: agent.id,
    name: agent.name,
    installed,
    supportsAcp: agentSupportsAcp(agent.capabilities),
    models,
  };
}

async function buildRemoteAgentCatalog(
  operations: AgentOperations,
  runtimes: AgentsRuntimeBroker
): Promise<RemoteAgentCatalogItem[]> {
  let payloads: AgentPayload[] = [];
  try {
    const runtime = await runtimes.client(LOCAL_HOST_REF);
    if (runtime.success && typeof operations.list === 'function') {
      const listed = await operations.list(
        sshConnectionIdOf(LOCAL_HOST_REF),
        runtime.data.hostDependencies
      );
      if (Array.isArray(listed)) payloads = listed;
    }
  } catch {
    // Fall back to static plugin metadata if local host probing fails.
  }

  const byId = new Map<string, RemoteAgentCatalogItem>();
  for (const payload of payloads) {
    byId.set(payload.id, toRemoteCatalogItem(payload, payload.status === 'available'));
  }

  try {
    if (typeof operations.listMetadata === 'function') {
      const metadataList = await operations.listMetadata();
      if (Array.isArray(metadataList)) {
        for (const meta of metadataList) {
          if (!byId.has(meta.id)) {
            byId.set(meta.id, toRemoteCatalogItem(meta, false));
          }
        }
      }
    }
  } catch {
    // Keep already-collected local payloads if metadata listing fails.
  }

  return [...byId.values()];
}

/** Ana makine durumuna ayrı çalışma makinesinin durumunu ekler. */
type ColabStatusWithWork = ColabQwenStatus & {
  workSlot: ColabWorkSlotStatus;
  workSlots: ColabWorkSlotStatus[];
  defaultWorkSlotId: string | null;
  mainSharedAsWork: boolean;
};

function withWorkSlot(status: ColabQwenStatus): ColabStatusWithWork {
  const workSlots = listColabWorkSlots();
  if (workSlots.some((slot) => slot.autoScaled === true && slot.active)) {
    ensureColabAutoScaleReaperRunning();
  }
  return {
    ...status,
    workSlot: getColabWorkSlotStatus(),
    workSlots,
    defaultWorkSlotId: getPrimaryColabWorkspaceId(),
    mainSharedAsWork: isMainSharedAsWork(),
  };
}

/**
 * Makine kapatıldıktan sonra hesapların saatlik tüketimini hemen tazele; yoksa panel bir süre
 * kapanan makinenin tüketimini de toplamda gösterir.
 */
async function withFreshAccounts(status: ColabQwenStatus): Promise<ColabStatusWithWork> {
  const refreshed = await refreshColabQwenStatus().catch(() => status);
  return withWorkSlot(refreshed);
}
