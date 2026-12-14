// The single plugin registry
import type { CLIAgentPluginProvider } from '@orkestra/core/services/agent-plugins/api/plugins';
import { createPluginRegistry } from '@orkestra/shared/plugins';
import { createDynamicAgentRegistry } from './custom-acp/dynamic-registry';
import { CUSTOM_ACP_AGENTS_FILE_ENV } from './custom-acp/schema';
import { provider as antigravity } from './impl/antigravity';
import { provider as claude } from './impl/claude';
import { provider as codex } from './impl/codex';
import { provider as glm } from './impl/glm';
import { provider as grok } from './impl/grok';
import { provider as kimi } from './impl/kimi';
import { provider as qwenColab } from './impl/qwen-colab';

export {
  assignColabMainMachineToMedia,
  beginColabComputeJob,
  COLAB_MAIN_MEDIA_ROLE_MESSAGE,
  DEFAULT_AI_IDLE_MINUTES,
  DEFAULT_COMPUTE_IDLE_MINUTES,
  deriveMeasuredMachineRates,
  endColabComputeJob,
  ensureColabQwenReady,
  ensureColabVmGuardian,
  evaluateColabIdlePolicy,
  getColabComputeConfig,
  getColabQwenStatus,
  isColabMainAssignedToMedia,
  isStopAiEngineIntent,
  isStopMachineIntent,
  recordColabAiActivity,
  recordColabComputeActivity,
  recordColabMachineRates,
  refreshColabMainHardware,
  refreshColabQwenStatus,
  resolveColabConfigPath,
  resolveSharedStatePath,
  startColabAiEngine,
  startColabComputeVm,
  startColabWatchdog,
  stopColabAiEngine,
  stopColabQwenRuntime,
  subscribeColabQwenStatus,
  updateColabComputeConfig,
  type ColabAiFamily,
  type ColabAiStatus,
  type ColabComputeConfig,
  type ColabGpuTier,
  type ColabHardwareInfo,
  type ColabIdleAction,
  type ColabIdleEvaluation,
  type ColabIdlePolicyInput,
  type ColabMachineRole,
  type ColabOffloadMode,
  type ColabQwenPhase,
  type ColabQwenStatus,
  type ColabQwenVariant,
  type ColabWatchdogOptions,
} from './impl/qwen-colab/runtime';

export {
  buildVmGuardianScript,
  downloadFromColab,
  execOnColab,
  getColabJobStatus,
  inspectColabHardware,
  parseColabHardwareOutput,
  startColabJob,
  stopColabJob,
  uploadToColab,
  type ColabDownloadOptions,
  type ColabExecOptions,
  type ColabExecResult,
  type ColabJobDetail,
  type ColabJobInfo,
  type ColabJobStartOptions,
  type ColabJobStatusResult,
  type ColabTransferResult,
  type ColabUploadOptions,
} from './impl/qwen-colab/compute';

export {
  colabAccountLabel,
  listColabAccountIds,
  readAllColabAccounts,
  type ColabAccountInfo,
} from './impl/qwen-colab/accounts';

export {
  adoptMainMachineAsWorkSlot,
  COLAB_MAIN_WORKSPACE_ID,
  COLAB_WORK_SESSION,
  colabWorkSlotLabel,
  dismissColabWorkSlot,
  getColabWorkSlotsState,
  getColabWorkSlotStatus,
  getDefaultColabWorkSlotId,
  getPrimaryColabWorkspaceId,
  isMainSharedAsWork,
  listColabWorkSlots,
  MAX_COLAB_WORK_SLOTS,
  refreshColabWorkSlot,
  refreshColabWorkSlots,
  refreshColabWorkSlotsHardware,
  resolveColabComputeTarget,
  resolveColabWorkspaceRef,
  returnWorkMachineToMain,
  setDefaultColabWorkSlot,
  setMainSharedAsWork,
  startColabWorkSlot,
  stopColabWorkSlot,
  type AdoptMainMachineOptions,
  type ColabWorkSlotStatus,
  type StartColabWorkSlotOptions,
} from './impl/qwen-colab/work-slot';

export {
  closeColabWorkspace,
  listColabWorkspaceJobs,
  moveColabJobs,
  type CloseColabWorkspaceResult,
  type ColabWorkspaceJob,
  type ColabWorkspaceJobs,
  type MoveColabJobsResult,
} from './impl/qwen-colab/workspace-jobs';

export {
  downloadColabPathToHost,
  ensureColabToolboxForWorkspace,
  invalidateProjectSyncSession,
  resolveColabProjectDir,
  runProjectOnColab,
  syncProjectToColab,
  uploadHostPathToColab,
  type ColabHostProcess,
  type ColabProjectRunOptions,
  type ColabProjectRunResult,
  type ColabProjectSyncResult,
  type ColabRemoteProjectHost,
} from './impl/qwen-colab/project-sync';

export {
  classifyColabCommand,
  type ClassifyColabCommandOptions,
  type ColabCommandCategory,
  type ColabCommandClassification,
  type ColabCommandTarget,
} from './impl/qwen-colab/compute-routing';

export {
  COLAB_TOOLBOX_DIR,
  COLAB_TOOLBOX_VERSION,
  ensureColabToolbox,
} from './impl/qwen-colab/toolbox';

export {
  AUTO_SCALE_IDLE_GRACE_MS,
  AUTO_SCALE_MACHINE_CANDIDATES,
  AUTO_SCALE_MAX_WORKERS,
  AUTO_SCALE_VM_GUARD_IDLE_MINUTES,
  detectColabBottleneck,
  ensureColabAutoScaleReaperRunning,
  pickAutoScaleAccount,
  reapIdleColabAutoScaledSlots,
  stopColabAutoScaleReaper,
  triggerColabAutoScaleBurst,
  resolveAutoScaledColabTarget,
  type ColabBottleneckDecision,
  type ColabBottleneckSignals,
} from './impl/qwen-colab/autoscaler';

export {
  runMacProject,
  supportsMacWorker,
  type MacProjectRequest,
  type MacProjectResult,
} from './impl/qwen-colab/mac-project';

export type {
  MacWorker,
  ProjectHostProfile,
  RouteTiming,
  WorkRoute,
} from './impl/qwen-colab/compute-speed';

export { asAgentProviderId } from './types';
export type { AgentProviderId } from './types';
export * from './custom-acp/schema';
export {
  createCustomAcpProvider,
  customAcpAuthDescriptor,
  customAcpMcpConfigPath,
} from './custom-acp/provider';
export {
  createDynamicAgentRegistry,
  type DynamicAgentRegistry,
} from './custom-acp/dynamic-registry';
export {
  BUILT_IN_ACP_REGISTRY_AGENT_IDS,
  builtInProviderForRegistryAgent,
} from './custom-acp/builtin-registry-ids';
export { connectStdioAcp } from './helpers/acp-stdio';

const builtInRegistry = createPluginRegistry<CLIAgentPluginProvider>();

for (const p of [claude, codex, kimi, glm, antigravity, grok, qwenColab]) {
  builtInRegistry.register(p);
}

// İlk görülen yol sabitlenir; böylece ortamın sonradan yeniden yazılması kaydı boşaltmaz.
let customAgentsFile: string | undefined;

/** Yerleşik ajanlar + kullanıcının eklediği ACP ajanları (yalnızca yerel host süreçlerinde). */
export const pluginRegistry = createDynamicAgentRegistry({
  builtIns: builtInRegistry,
  filePath: () =>
    (customAgentsFile ??= process.env[CUSTOM_ACP_AGENTS_FILE_ENV]?.trim() || undefined),
});
