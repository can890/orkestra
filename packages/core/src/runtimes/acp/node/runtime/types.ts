import type { Logger } from '@orkestra/shared/logger';
import type { Clock } from '@orkestra/shared/scheduling';
import type { AcpStartInputWire, PromptInput, PromptPlacement } from '#runtimes/acp/api';
import type { AcpProcessHost } from '#runtimes/acp/api/transport';
import type { ResolvePromptAttachment } from '#runtimes/acp/node/session/cell-deps';
import type { AgentPluginHost, ResolvedAcpProvider } from '#services/agent-plugins/api/plugins';
import type { ConversationLifecycleReporter } from '#services/conversation-reports/node';
import type { SessionIntentStore } from '#services/session-intents/api';
import type { IdlePolicyConfig } from '#services/session-lifecycle/api';
import type { QuietAgentProbe } from './quiet-agent-probe';

export type AcpStartInput = AcpStartInputWire;

export type ResolveAcpProvider = (providerId: string) => ResolvedAcpProvider | null;

export type {
  ResolvedPromptAttachment,
  ResolvePromptAttachment,
} from '#runtimes/acp/node/session/cell-deps';

export type AcpRuntimeProcessHost = Omit<AcpProcessHost, 'resolveSpawnContext'>;

export interface AcpRuntimeDeps {
  agentHost: AgentPluginHost;
  host: AcpRuntimeProcessHost;
  resolveAttachment: ResolvePromptAttachment;
  intents: SessionIntentStore;
  /** Lifecycle reports into the conversation index (spec §3.3); defaults to a no-op. */
  conversationReports?: ConversationLifecycleReporter;
  clock?: Clock;
  lifecycle?: {
    session?: IdlePolicyConfig;
    sweepIntervalMs?: number;
    connectionIdleTtlMs?: number;
    activationDrainTimeoutMs?: number;
    /**
     * Finds which local agent processes are quiet (see `QuietAgentProbe`); only sessions it
     * confirms can use `idle-after.quietMs`. Defaults to a local `ps` probe.
     */
    quietAgentProbe?: QuietAgentProbe;
  };
  logger: Logger;
}

export interface SendPromptInput {
  conversationId: string;
  promptId: string;
  prompt: PromptInput;
  /** 'queue' always queues; 'auto' (default) delivers if idle and queues while a turn is active. */
  placement?: PromptPlacement;
}
