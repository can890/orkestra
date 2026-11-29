import type { HostRef } from '@orkestra/core/primitives/host/api';
import { useMemo } from 'react';
import { hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import { useAgentInstallationStatuses } from '@core/features/agents/api/browser/use-agent-installation-statuses';
import { useAgents } from '@core/features/agents/api/browser/use-agents';
import { evaluateUsageExhaustion } from '@core/features/usage-limits/api/usage-capacity';
import { useProviderCapacities } from '@core/features/usage-limits/contributions/browser/use-provider-capacities';
import { agentSupportsAcp } from '@core/primitives/agents/api';
import {
  listHandoffCandidates,
  type HandoffAgentInfo,
  type HandoffCapacities,
} from './handoff-suggestions';

/**
 * Devredilebilecek ajanlar ("Başka ajana devret" penceresiyle aynı kaynak: ajan listesi +
 * kurulum durumu) ve kullanım kapasiteleri. `enabled` false iken kullanım sorgusu yapılmaz.
 */
export function useHandoffAgents(
  connectionId: string | undefined,
  currentProviderId: string | null,
  enabled: boolean,
  currentModel?: string | null
): {
  host: HostRef;
  candidates: HandoffAgentInfo[];
  capacities: HandoffCapacities;
  now: number;
} {
  const host = useMemo(() => hostRefFromConnectionId(connectionId), [connectionId]);
  const { data: agents } = useAgents(host);
  const { data: statuses } = useAgentInstallationStatuses(host);
  const { capacities, snapshot, now } = useProviderCapacities(host, { enabled });

  const candidates = useMemo(
    () =>
      listHandoffCandidates({
        agents: (agents ?? []).map((agent) => ({
          id: agent.id,
          name: agent.name,
          supportsAcp: agentSupportsAcp(agent.capabilities),
        })),
        installedIds: statuses
          ?.filter((status) => status.status === 'available')
          .map((status) => status.id),
        currentProviderId,
      }),
    [agents, statuses, currentProviderId]
  );

  const handoffCapacities = useMemo<HandoffCapacities>(() => {
    const usageByProvider = new Map(
      (snapshot?.providers ?? []).map((providerUsage) => [providerUsage.providerId, providerUsage])
    );
    return Object.fromEntries(
      Object.entries(capacities).map(([id, capacity]) => {
        const providerUsage = usageByProvider.get(id);
        const exhaustion = evaluateUsageExhaustion(
          providerUsage,
          now,
          id === currentProviderId ? currentModel : undefined
        );
        return [
          id,
          {
            status: capacity.status,
            exhausted: exhaustion.exhausted,
            resetsAt:
              (exhaustion.exhausted ? exhaustion.window?.resetsAt : undefined) ??
              capacity.window?.resetsAt,
          },
        ];
      })
    );
  }, [capacities, snapshot, now, currentProviderId, currentModel]);

  return { host, candidates, capacities: handoffCapacities, now };
}
