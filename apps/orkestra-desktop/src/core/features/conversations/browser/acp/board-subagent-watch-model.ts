import type { SubagentPhase, SubagentSource, ToolNode, TranscriptTurn } from '@orkestra/chat-ui';
import type { AgentActivityEntry, AgentState } from '@orkestra/core/runtimes/acp/api/client';
import type { OrchestraWorkerSummary } from '@core/features/orchestra/api/orchestra';
import {
  formatOrchestraTeamRoleLabel,
  formatOrchestraWorkerDisplayName,
  resolveOrchestraWorkerPhase,
} from '@core/features/orchestra/api/orchestra-subagent-adapter';
import {
  collectOrchestraSpawns,
  findToolNode,
  nativeSubagentName,
  nativeSubagentPhase,
  toolFeedEntries,
} from './subagent-activity';

export interface BoardWatchAgent extends AgentState {
  /** Pano mini izleyicide benzersiz seçim anahtarı. */
  watchKey: string;
  /** Yerel alt ajan mı yoksa Orkestra işçisi mi. */
  source: SubagentSource;
  /** Orkestra işçisi ise kendi sohbet kimliği. */
  workerId?: string;
  /** Sağlayıcının görünen adı (ör. Claude Code, Codex, Antigravity). */
  providerName?: string;
  /** Orkestra işçisinin zorluk derecesi (trivial | standard | hard | critical). */
  difficulty?: string;
  /** Model bilgisi alt ajandan gelmeyip ana oturumdan devralındıysa true. */
  modelInherited?: boolean;
  /** Efor bilgisi alt ajandan gelmeyip ana oturumdan devralındıysa true. */
  effortInherited?: boolean;
}

export interface BoardWatchParentContext {
  providerId?: string;
  providerName?: string;
  model?: string;
  effort?: string;
}

export interface BoardWatchOrchestraLookup {
  workerFor(toolCallId: string): OrchestraWorkerSummary | null;
  phaseFor(toolCallId: string): SubagentPhase | undefined;
  phaseForWorker?(workerId: string): SubagentPhase | undefined;
  workers?: readonly OrchestraWorkerSummary[];
}

const DIFFICULTY_LABELS: Record<string, string> = {
  trivial: 'Basit',
  standard: 'Standart',
  hard: 'Zor',
  critical: 'Kritik',
};

const MODEL_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max|ultra|persistent)$/i;
const RAW_MODEL_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;
const DIFFICULTY_SUFFIX_RE = /\b(?:trivial|standard|hard|critical|basit|standart|zor|kritik)$/i;

export function formatDifficultyLabel(difficulty?: string | null): string | null {
  if (!difficulty) return null;
  const key = difficulty.trim().toLowerCase();
  return DIFFICULTY_LABELS[key] ?? difficulty.trim();
}

export function formatEffortLabel(effort?: string | null): string | null {
  if (!effort) return null;
  const e = effort.trim().toLowerCase();
  if (e === 'low') return 'Düşük';
  if (e === 'medium') return 'Orta';
  if (e === 'high') return 'Yüksek';
  if (e === 'xhigh') return 'Çok Yüksek';
  if (e === 'max') return 'Maks';
  if (e === 'ultra') return 'Ultra';
  if (e === 'persistent') return 'Sürekli';
  return effort;
}

export function providerLabel(provider?: string | null): string {
  const p = (provider || '').toLowerCase();
  if (p === 'codex') return 'Codex';
  if (p === 'claude') return 'Claude';
  if (p === 'kimi') return 'Kimi';
  if (p === 'grok') return 'Grok';
  if (p === 'glm') return 'GLM';
  if (p === 'qwen-colab') return 'Qwen 4 (Colab)';
  if (p === 'gemini') return 'Gemini';
  if (p === 'opencode') return 'OpenCode';
  if (p === 'antigravity') return 'Antigravity';
  return provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : 'Ajan';
}

/**
 * Uzun `<ajan> · <model> · <zorluk> — <görev>` öneklerini temizleyerek
 * kullanıcıya yalın ve görev odaklı başlık gösterir.
 */
export function formatCleanSubagentName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const dashMatch = trimmed.match(/^(.+?)\s+[—–]\s+(.+)$/);
  if (dashMatch) {
    const prefix = dashMatch[1]!.trim();
    const rest = dashMatch[2]!.trim();
    if (rest && (prefix.includes('·') || DIFFICULTY_SUFFIX_RE.test(prefix))) {
      return rest;
    }
  }
  return trimmed;
}

export function formatModelLabel(model?: string | null): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'opus') return 'Opus';
  if (lower === 'sonnet') return 'Sonnet';
  if (lower === 'haiku') return 'Haiku';

  const withoutEffort = trimmed.replace(MODEL_EFFORT_SUFFIX_RE, '').trim();
  if (!withoutEffort) return trimmed;

  // Zaten okunaklı insan adıysa (boşluk içeriyor veya büyük harfli biçimlendirilmişse) koru.
  if (!withoutEffort.includes('-') || !RAW_MODEL_SLUG_RE.test(withoutEffort)) {
    return withoutEffort;
  }

  const rawParts = withoutEffort.split('-').filter(Boolean);
  const mergedParts: string[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const current = rawParts[i]!;
    const next = rawParts[i + 1];
    if (i > 0 && /^\d{1,2}$/.test(current) && next && /^\d{1,2}$/.test(next)) {
      mergedParts.push(`${current}.${next}`);
      i += 1;
      continue;
    }
    mergedParts.push(current);
  }

  return mergedParts
    .map((part) => {
      if (/^(?:gpt|glm|ai)$/i.test(part)) return part.toUpperCase();
      if (/^\d+(?:\.\d+)*$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function modelAlreadyIncludesEffort(
  modelLabel: string,
  effortLabel: string,
  rawEffort?: string
): boolean {
  const lowerModel = modelLabel.trim().toLocaleLowerCase('tr-TR');
  const lowerEffort = effortLabel.trim().toLocaleLowerCase('tr-TR');
  if (lowerModel.endsWith(`(${lowerEffort})`)) return true;
  if (rawEffort && lowerModel.endsWith(`(${rawEffort.trim().toLocaleLowerCase('tr-TR')})`)) {
    return true;
  }
  return false;
}

/** Tek satırlık, tekrar etmeyen model/efor/sağlayıcı özeti (ör. `Gemini 4 Neon · Yüksek`). */
export function formatSubagentMetaLine(
  provider?: string | null,
  model?: string | null,
  effort?: string | null
): string {
  const trimmedModel = model?.trim();
  const slugEffort = trimmedModel?.match(MODEL_EFFORT_SUFFIX_RE)?.[1];
  const modelLabel = trimmedModel ? formatModelLabel(trimmedModel) : null;
  const resolvedEffort = effort?.trim() || slugEffort;
  const effortLabel = resolvedEffort ? formatEffortLabel(resolvedEffort) : null;

  const primary = modelLabel ?? (provider ? providerLabel(provider) : null);
  const parts: string[] = [];
  if (primary) parts.push(primary);
  if (
    effortLabel &&
    (!modelLabel || !modelAlreadyIncludesEffort(modelLabel, effortLabel, resolvedEffort))
  ) {
    parts.push(effortLabel);
  }
  return parts.join(' · ');
}

function phaseToAgentStatus(phase: SubagentPhase | undefined): AgentState['status'] {
  if (phase === 'completed') return 'completed';
  if (phase === 'failed') return 'failed';
  return 'running';
}

function activitiesFromToolNode(node: Extract<ToolNode, { kind: 'spawn-subagent-tool-call' }>): AgentActivityEntry[] {
  if (!node.children?.length) return [];
  return toolFeedEntries(node.children)
    .filter((entry): entry is Extract<typeof entry, { kind: 'tool' }> => entry.kind === 'tool')
    .map<AgentActivityEntry>((entry) => ({
      id: entry.id,
      kind: entry.status === 'error' ? 'error' : 'tool',
      title: entry.title,
      ...(entry.detail ? { detail: entry.detail } : {}),
      status: entry.status,
    }));
}

function collectSpawnSubagentNodes(
  turns: readonly TranscriptTurn[]
): Array<Extract<ToolNode, { kind: 'spawn-subagent-tool-call' }>> {
  const result: Array<Extract<ToolNode, { kind: 'spawn-subagent-tool-call' }>> = [];
  const visit = (nodes: readonly ToolNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'spawn-subagent-tool-call') {
        result.push(node);
      }
      if ('children' in node && node.children?.length) {
        visit(node.children);
      }
    }
  };
  for (const turn of turns) {
    const tools = turn.items.filter(
      (item): item is ToolNode => item.kind !== 'message' && item.kind !== 'thinking'
    );
    visit(tools);
  }
  return result;
}

/**
 * Bir sohbetin canlı `store.agents` kayıtlarını, transkriptteki `spawn-subagent-tool-call`
 * düğümlerini ve Orkestra işçilerini tek, zenginleştirilmiş Pano mini izleme listesinde birleştirir.
 * Sağlayıcı, model ve efor alanları alt ajan üzerinde yoksa ana oturumdan devralınır.
 */
export function collectBoardWatchAgents(input: {
  agents: readonly AgentState[];
  turns: readonly TranscriptTurn[];
  parent: BoardWatchParentContext;
  orchestra?: BoardWatchOrchestraLookup;
}): BoardWatchAgent[] {
  const { agents, turns, parent, orchestra } = input;
  const items: BoardWatchAgent[] = [];
  const seenToolCalls = new Set<string>();
  const seenAgentIds = new Set<string>();
  const parentModel = parent.model?.trim() || undefined;
  const parentEffort = parent.effort?.trim() || undefined;
  const parentProvider = parent.providerId?.trim() || undefined;

  for (const agent of agents) {
    let node = agent.toolCallId ? findToolNode(turns, agent.toolCallId) : null;
    if (!node && agent.agentId) {
      node =
        collectSpawnSubagentNodes(turns).find((candidate) => candidate.agentId === agent.agentId) ??
        null;
    }

    let resolvedName = agent.name;
    let resolvedPrompt = agent.prompt?.trim() ? agent.prompt : undefined;
    let resolvedSummary = agent.summary?.trim() ? agent.summary : undefined;
    let resolvedActivities = agent.activities;

    if (node && node.kind === 'spawn-subagent-tool-call') {
      if (!resolvedName || resolvedName.trim() === 'Agent') {
        resolvedName = nativeSubagentName(node);
      }
      if (!resolvedPrompt && node.inputSummary?.trim()) {
        resolvedPrompt = node.inputSummary.trim();
      }
      if (!resolvedSummary && node.outputText?.trim()) {
        resolvedSummary = node.outputText.trim();
      }
      if ((!resolvedActivities || resolvedActivities.length === 0) && node.children?.length) {
        resolvedActivities = activitiesFromToolNode(node);
      }
    }

    const ownProvider = agent.provider?.trim() || undefined;
    const ownModel = agent.model?.trim() || undefined;
    const ownEffort = agent.effort?.trim() || undefined;
    const resolvedProvider = ownProvider ?? parentProvider;
    const resolvedModel = ownModel ?? parentModel;
    const resolvedEffort = ownEffort ?? parentEffort;
    const resolvedProviderName =
      !ownProvider || ownProvider === parentProvider ? parent.providerName : undefined;
    const watchKey = agent.toolCallId || agent.agentId;

    if (agent.toolCallId) seenToolCalls.add(agent.toolCallId);
    if (agent.agentId) seenAgentIds.add(agent.agentId);

    items.push({
      ...agent,
      watchKey,
      source: 'subagent',
      name: resolvedName || 'Alt ajan',
      ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      ...(resolvedProviderName ? { providerName: resolvedProviderName } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(resolvedPrompt ? { prompt: resolvedPrompt } : {}),
      ...(resolvedSummary ? { summary: resolvedSummary } : {}),
      ...(resolvedActivities ? { activities: resolvedActivities } : {}),
      modelInherited: !ownModel && Boolean(parentModel),
      effortInherited: !ownEffort && Boolean(parentEffort),
    });
  }

  // Transkriptte görünen ama store.agents listesinde henüz/artık bulunmayan yerel alt ajanlar
  for (const node of collectSpawnSubagentNodes(turns)) {
    if (seenToolCalls.has(node.toolCallId)) continue;
    if (node.agentId && seenAgentIds.has(node.agentId)) continue;
    seenToolCalls.add(node.toolCallId);
    if (node.agentId) seenAgentIds.add(node.agentId);

    const phase = nativeSubagentPhase(node);
    const activities = activitiesFromToolNode(node);
    items.push({
      watchKey: node.toolCallId || node.id,
      source: 'subagent',
      agentId: node.agentId ?? node.toolCallId,
      toolCallId: node.toolCallId,
      launchTurnId: null,
      name: nativeSubagentName(node),
      status: phaseToAgentStatus(phase),
      statusUnknown: phase === 'unknown' ? true : undefined,
      startedAt: 0,
      background: node.background,
      ...(parentProvider ? { provider: parentProvider } : {}),
      ...(parent.providerName ? { providerName: parent.providerName } : {}),
      ...(parentModel ? { model: parentModel, modelInherited: true } : {}),
      ...(parentEffort ? { effort: parentEffort, effortInherited: true } : {}),
      ...(node.inputSummary?.trim() ? { prompt: node.inputSummary.trim() } : {}),
      ...(node.outputText?.trim() ? { summary: node.outputText.trim() } : {}),
      ...(activities.length > 0 ? { activities } : {}),
    });
  }

  // Orkestra işçileri (spawn_agent çağrıları + henüz döküme düşmemiş kayıtlı işçiler)
  if (orchestra) {
    const seenWorkerIds = new Set<string>();
    const spawns = collectOrchestraSpawns(turns);
    for (const spawn of spawns) {
      if (seenToolCalls.has(spawn.toolCallId)) continue;
      seenToolCalls.add(spawn.toolCallId);
      const worker = orchestra.workerFor(spawn.toolCallId);
      if (worker) seenWorkerIds.add(worker.workerId);
      const phase =
        spawn.status === 'error'
          ? 'failed'
          : (orchestra.phaseFor(spawn.toolCallId) ??
            (worker ? resolveOrchestraWorkerPhase(worker) : undefined) ??
            (spawn.status === 'done' ? 'running' : 'spawning'));
      const workerModel = worker?.modelName?.trim() || worker?.model?.trim() || undefined;
      const workerEffort = worker?.effort?.trim() || undefined;
      const workerRole =
        formatOrchestraTeamRoleLabel(worker?.teamRole) ?? worker?.role?.trim() ?? undefined;
      const workerPrompt =
        worker?.description?.trim() ||
        worker?.reason?.trim() ||
        spawn.inputSummary?.trim() ||
        worker?.title?.trim() ||
        undefined;
      const workerSummary =
        worker?.errorMessage?.trim() || worker?.report?.trim() || undefined;

      items.push({
        watchKey: spawn.toolCallId,
        source: 'orchestra-worker',
        workerId: worker?.workerId,
        agentId: worker?.workerId ?? spawn.toolCallId,
        toolCallId: spawn.toolCallId,
        launchTurnId: null,
        name: worker
          ? formatOrchestraWorkerDisplayName(worker, spawn.inputSummary)
          : spawn.inputSummary?.trim() || 'Orkestra işçisi',
        status: phaseToAgentStatus(phase),
        ...(phase === 'unknown' ? { statusUnknown: true } : {}),
        ...(worker?.status === 'cancelled' ? { interrupted: true } : {}),
        startedAt: worker?.createdAt ?? 0,
        ...(worker?.settledAt ? { completedAt: worker.settledAt } : {}),
        ...(worker?.providerId ? { provider: worker.providerId } : {}),
        ...(worker?.agentName ? { providerName: worker.agentName } : {}),
        ...(workerModel ? { model: workerModel } : {}),
        ...(workerEffort ? { effort: workerEffort } : {}),
        ...(workerRole ? { role: workerRole } : {}),
        ...(worker?.difficulty ? { difficulty: worker.difficulty } : {}),
        ...(workerPrompt ? { prompt: workerPrompt } : {}),
        ...(workerSummary ? { summary: workerSummary } : {}),
      });
    }

    for (const worker of orchestra.workers ?? []) {
      if (seenWorkerIds.has(worker.workerId) || seenAgentIds.has(worker.workerId)) continue;
      seenWorkerIds.add(worker.workerId);
      const phase =
        orchestra.phaseForWorker?.(worker.workerId) ?? resolveOrchestraWorkerPhase(worker);
      const workerModel = worker.modelName?.trim() || worker.model?.trim() || undefined;
      const workerEffort = worker.effort?.trim() || undefined;
      const workerRole =
        formatOrchestraTeamRoleLabel(worker.teamRole) ?? worker.role?.trim() ?? undefined;
      const workerPrompt =
        worker.description?.trim() || worker.reason?.trim() || worker.title?.trim() || undefined;
      const workerSummary = worker.errorMessage?.trim() || worker.report?.trim() || undefined;

      items.push({
        watchKey: worker.workerId,
        source: 'orchestra-worker',
        workerId: worker.workerId,
        agentId: worker.workerId,
        toolCallId: worker.workerId,
        launchTurnId: null,
        name: formatOrchestraWorkerDisplayName(worker),
        status: phaseToAgentStatus(phase),
        ...(phase === 'unknown' ? { statusUnknown: true } : {}),
        ...(worker.status === 'cancelled' ? { interrupted: true } : {}),
        startedAt: worker.createdAt,
        ...(worker.settledAt ? { completedAt: worker.settledAt } : {}),
        ...(worker.providerId ? { provider: worker.providerId } : {}),
        ...(worker.agentName ? { providerName: worker.agentName } : {}),
        ...(workerModel ? { model: workerModel } : {}),
        ...(workerEffort ? { effort: workerEffort } : {}),
        ...(workerRole ? { role: workerRole } : {}),
        ...(worker.difficulty ? { difficulty: worker.difficulty } : {}),
        ...(workerPrompt ? { prompt: workerPrompt } : {}),
        ...(workerSummary ? { summary: workerSummary } : {}),
      });
    }
  }

  return items.sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1;
    if (b.status === 'running' && a.status !== 'running') return 1;
    return b.startedAt - a.startedAt;
  });
}

/**
 * İstenen `toolCallId`, `agentId` veya `watchKey` ile eşleşen öğenin `watchKey` değerini döndürür;
 * bulunamazsa ilk aktif (yoksa ilk) alt ajana düşer.
 */
export function findMatchingWatchKey(
  items: readonly BoardWatchAgent[],
  requestedKey: string | null | undefined
): string | null {
  if (items.length === 0) return null;
  if (requestedKey) {
    const match = items.find(
      (item) =>
        item.watchKey === requestedKey ||
        item.toolCallId === requestedKey ||
        item.agentId === requestedKey ||
        item.workerId === requestedKey
    );
    if (match) return match.watchKey;
  }
  return items[0]?.watchKey ?? null;
}
