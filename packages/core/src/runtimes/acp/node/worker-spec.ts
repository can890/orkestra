import type { Logger } from '@orkestra/shared/logger';
import type { PluginRegistry } from '@orkestra/shared/plugins';
import type { ProvidedWireComponentRequirements } from '@orkestra/wire/worker';
import type { WireComponentWorkerCreateOptions } from '@orkestra/wire/worker';
import type { z } from 'zod';
import type { CLIAgentPluginProvider } from '#services/agent-plugins/api/plugins';
import { QUIET_SESSION_IDLE_MS, SESSION_IDLE_MS } from '#services/session-lifecycle/api';
import { type acpComponentConfigSchema, createAcpComponent } from './component';

/**
 * An ACP agent connection with no live session is reclaimed after two idle
 * minutes; reconnecting re-establishes it transparently.
 */
export const ACP_CONNECTION_IDLE_TTL_MS = 120_000;

type AcpComponent = ReturnType<typeof createAcpComponent>;
type AcpWorkerOptions = WireComponentWorkerCreateOptions<
  AcpComponent['requirements'],
  z.infer<typeof acpComponentConfigSchema>
>;

export type AcpWorkerSpecInput = {
  pluginRegistry: PluginRegistry<CLIAgentPluginProvider>;
  executable: string;
  env: NodeJS.ProcessEnv;
  logger?: Logger;
  dependencies: ProvidedWireComponentRequirements<AcpComponent['requirements']>;
  intentsFilePath: string;
  /** Optional shorter desktop window for verified quiet sessions and unused connections. */
  quietIdleMs?: number;
};

/**
 * Spawn spec for the ACP session runtime worker. Sessions idle out after
 * SESSION_IDLE_MS without output, or QUIET_SESSION_IDLE_MS when the runtime verified nothing
 * would die with the agent process; idle agent connections are reclaimed after
 * ACP_CONNECTION_IDLE_TTL_MS. The plugin registry is injected by the embedding
 * app so core stays plugin-free.
 */
export function acpWorkerSpec(
  input: AcpWorkerSpecInput
): readonly [AcpComponent, AcpWorkerOptions] {
  return [
    createAcpComponent({
      pluginRegistry: input.pluginRegistry,
      logger: input.logger,
    }),
    {
      name: 'acp',
      executable: input.executable,
      env: input.env,
      dependencies: input.dependencies,
      config: {
        intentsFilePath: input.intentsFilePath,
        lifecycle: {
          session: {
            kind: 'idle-after',
            outputMs: SESSION_IDLE_MS,
            quietMs: input.quietIdleMs ?? QUIET_SESSION_IDLE_MS,
          },
          connectionIdleTtlMs: input.quietIdleMs ?? ACP_CONNECTION_IDLE_TTL_MS,
          ...(input.quietIdleMs !== undefined
            ? { sweepIntervalMs: Math.min(60_000, Math.ceil(input.quietIdleMs / 6)) }
            : {}),
        },
      },
    },
  ];
}
