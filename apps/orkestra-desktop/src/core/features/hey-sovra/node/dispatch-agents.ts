import type { CLIAgentPluginProvider } from '@orkestra/core/services/agent-plugins/api/plugins';
import { listPlugins } from '@core/features/agents/api/node/plugin-registry';
import type {
  HeySovraDispatchAgentOption,
  HeySovraDispatchOption,
} from '@core/features/hey-sovra/api/contract';
import { isManagedProviderHidden } from '@core/primitives/managed-policy/api/node/active-policy';

const PRIMARY_PROVIDER_ORDER = ['antigravity', 'claude', 'codex'] as const;

export const STANDARD_PROVIDER_EFFORTS: Readonly<Record<string, readonly HeySovraDispatchOption[]>> = {
  antigravity: [
    { id: 'low', name: 'Düşük' },
    { id: 'medium', name: 'Orta' },
    { id: 'high', name: 'Yüksek' },
    { id: 'xhigh', name: 'Çok Yüksek' },
  ],
  claude: [
    { id: 'low', name: 'Düşük' },
    { id: 'medium', name: 'Orta' },
    { id: 'high', name: 'Yüksek' },
    { id: 'xhigh', name: 'Çok Yüksek' },
    { id: 'max', name: 'Maksimum' },
  ],
  codex: [
    { id: 'low', name: 'Düşük' },
    { id: 'medium', name: 'Orta' },
    { id: 'high', name: 'Yüksek' },
    { id: 'xhigh', name: 'Çok Yüksek' },
  ],
};

function providerSortRank(id: string): number {
  const index = PRIMARY_PROVIDER_ORDER.indexOf(id as (typeof PRIMARY_PROVIDER_ORDER)[number]);
  return index === -1 ? PRIMARY_PROVIDER_ORDER.length : index;
}

function extractEffortOptions(plugin: CLIAgentPluginProvider): HeySovraDispatchOption[] {
  const effortCap = plugin.capabilities.effort as
    | { kind?: string; effortOptions?: Readonly<Record<string, { name?: string }>> }
    | undefined;
  if (effortCap?.kind === 'selectable' && effortCap.effortOptions) {
    return Object.entries(effortCap.effortOptions).map(([id, item]) => ({
      id,
      name: item?.name?.trim() || id,
    }));
  }
  const standard = STANDARD_PROVIDER_EFFORTS[plugin.metadata.id];
  return standard ? standard.map((item) => ({ ...item })) : [];
}

/**
 * ACP destekleyen ve yönetilen politika tarafından gizlenmeyen ajanları,
 * model ve efor seçenekleriyle birlikte Hey Sovra seçicisi için listeler.
 */
export function buildHeySovraDispatchAgents(
  plugins: readonly CLIAgentPluginProvider[]
): HeySovraDispatchAgentOption[] {
  return plugins
    .filter(
      (plugin) =>
        plugin.capabilities.acp?.kind === 'supported' &&
        !isManagedProviderHidden(plugin.metadata.id)
    )
    .map((plugin): HeySovraDispatchAgentOption => {
      const models: HeySovraDispatchOption[] =
        plugin.capabilities.models?.kind === 'selectable'
          ? Object.entries(plugin.capabilities.models.modelOptions).map(([id, model]) => ({
              id,
              name: model.name,
            }))
          : [];
      return {
        id: plugin.metadata.id,
        name: plugin.metadata.name,
        models,
        efforts: extractEffortOptions(plugin),
      };
    })
    .sort((a, b) => {
      const rankDiff = providerSortRank(a.id) - providerSortRank(b.id);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name, 'tr');
    });
}

export function listDesktopHeySovraDispatchAgents(): HeySovraDispatchAgentOption[] {
  return buildHeySovraDispatchAgents(listPlugins());
}

/**
 * Antigravity dışındaki sağlayıcılarda model ve efor ayrı iletilir.
 * Antigravity'de ise doğrudan modeller (`gemini-4-neon-high` vb.) efor soneki taşıdığından,
 * kullanıcı ayrı efor seçtiğinde desteklenen eşdeğer model varyantına otomatik hizalanır.
 */
export function resolveEffectiveDispatchModel(
  provider: string,
  requestedModel: string | null,
  requestedEffort: string | null,
  agents: readonly HeySovraDispatchAgentOption[]
): { model?: string; effort?: string } {
  const model = requestedModel?.trim() || null;
  const effort = requestedEffort?.trim() || null;

  let effectiveModel = model;
  if (
    provider === 'antigravity' &&
    model &&
    !model.includes('orchestrator') &&
    effort &&
    (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh')
  ) {
    const match = model.match(/^(.*)-(low|medium|high|xhigh)$/);
    if (match?.[1]) {
      const candidate = `${match[1]}-${effort}`;
      const antigravityAgent = agents.find((a) => a.id === 'antigravity');
      const hasCandidate =
        !antigravityAgent || antigravityAgent.models.some((item) => item.id === candidate);
      if (hasCandidate) {
        effectiveModel = candidate;
      }
    }
  }

  return {
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effort ? { effort } : {}),
  };
}
