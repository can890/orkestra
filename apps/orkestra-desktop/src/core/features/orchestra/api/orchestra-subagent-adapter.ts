import type { SubagentPhase, ToolNode, TranscriptTurn } from '@orkestra/chat-ui';
import {
  toolGroupDisplayLabel,
  type AgentActivityEntry,
  type AgentState,
} from '@orkestra/core/runtimes/acp/api/client';
import type { AgentStatus } from '@core/primitives/agents/api';
import type { OrchestraWorkerSummary } from './orchestra';

type TeamRoleKind = NonNullable<OrchestraWorkerSummary['teamRole']>;

const TEAM_ROLE_LABELS: Record<TeamRoleKind, string> = {
  worker: 'İşçi',
  verifier: 'Müfettiş',
  scribe: 'Yazman',
};

/** Blueprint rolünün kullanıcıya görünen kısa Türkçe etiketi. */
export function formatOrchestraTeamRoleLabel(
  teamRole: TeamRoleKind | null | undefined
): string | undefined {
  return teamRole ? TEAM_ROLE_LABELS[teamRole] : undefined;
}

/** Ajan Takımı işçisi başlığı mı (kenar çubuğu sohbet listesinde gizlenir, alt ajan panelinde görünür). */
export function isAgentTeamWorkerTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  const trimmed = title.trimStart();
  return (
    trimmed.startsWith('⚡ İşçi') ||
    trimmed.startsWith('🔍 Müfettiş') ||
    trimmed.startsWith('📝 Yazman')
  );
}

const DIFFICULTY_WORD = '(?:trivial|standard|hard|critical|basit|standart|zor|kritik)';
const DIFFICULTY_SUFFIX_RE = new RegExp(`(?:^|[\\s·|/,(-])${DIFFICULTY_WORD}\\)?$`, 'i');
const DIFFICULTY_DOT_PREFIX_RE = new RegExp(
  `^.+?\\s*·\\s*${DIFFICULTY_WORD}\\s*·\\s*(.+)$`,
  'i'
);

/** Alt ajan başlıklarındaki uzun `<ajan> · <model> · <zorluk> — ` önekini temizler. */
export function cleanSubagentTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const dashMatch = /\s+[—–]\s+/.exec(trimmed);
  if (dashMatch) {
    const left = trimmed.slice(0, dashMatch.index).trim();
    const right = trimmed.slice(dashMatch.index + dashMatch[0].length).trim();
    if (right && (left.includes('·') || DIFFICULTY_SUFFIX_RE.test(left))) {
      return right;
    }
  }

  const dotMatch = DIFFICULTY_DOT_PREFIX_RE.exec(trimmed);
  if (dotMatch?.[1]?.trim()) {
    return dotMatch[1].trim();
  }

  return trimmed;
}

/** İşçinin alt ajan satırlarında ve kartlarında görünecek temiz adı. */
export function formatOrchestraWorkerDisplayName(
  worker: Pick<OrchestraWorkerSummary, 'title' | 'description' | 'teamRole'>,
  spawnSummary?: string | null
): string {
  const rawBase =
    spawnSummary?.trim() || worker.description?.trim() || worker.title?.trim() || 'Alt ajan';
  const base = cleanSubagentTitle(rawBase) || rawBase;
  if (worker.teamRole === 'verifier' && !/^müfettiş(?=$|[\s·—:-])/i.test(base)) {
    return `Müfettiş · ${base}`;
  }
  if (worker.teamRole === 'scribe' && !/^yazman(?=$|[\s·—:-])/i.test(base)) {
    return `Yazman · ${base}`;
  }
  return base;
}

function phaseFromLiveStatus(status: AgentStatus | undefined): SubagentPhase | undefined {
  switch (status) {
    case 'working':
    case 'awaiting-input':
      return 'running';
    case 'error':
      return 'failed';
    case 'completed':
    case 'idle':
      return 'completed';
    default:
      return undefined;
  }
}

/** İşçinin canlı konuşma durumu ile kalıcı Orkestra durumunu tek alt ajan fazında birleştirir. */
export function resolveOrchestraWorkerPhase(
  worker: Pick<OrchestraWorkerSummary, 'status'>,
  liveStatus?: AgentStatus
): SubagentPhase {
  if (liveStatus === 'working' || liveStatus === 'awaiting-input') return 'running';
  if (liveStatus === 'error') return 'failed';
  switch (worker.status) {
    case 'done':
      return 'completed';
    case 'cancelled':
    case 'error':
      return 'failed';
    case 'lost':
      return 'unknown';
    case 'starting':
      return 'spawning';
    case 'running':
    case 'awaiting-permission':
      return phaseFromLiveStatus(liveStatus) ?? 'running';
    default:
      return phaseFromLiveStatus(liveStatus) ?? 'running';
  }
}

export function isOrchestraWorkerActive(
  worker: Pick<OrchestraWorkerSummary, 'status'>,
  liveStatus?: AgentStatus
): boolean {
  const phase = resolveOrchestraWorkerPhase(worker, liveStatus);
  return phase === 'running' || phase === 'spawning';
}

export type WorkerTranscriptSnapshot = {
  activities: AgentActivityEntry[];
  firstUserPrompt?: string;
  lastAssistantMessage?: string;
};

function toolDetailOf(node: ToolNode): string | undefined {
  switch (node.kind) {
    case 'read-tool-call':
      return node.locations?.[0]?.path ?? node.inputSummary;
    case 'create-file-tool-call':
    case 'modify-file-tool-call':
    case 'delete-file-tool-call':
      return node.path;
    case 'execute-tool-call':
      return node.command !== node.title ? node.command : node.inputSummary;
    case 'search-tool-call':
      return node.query !== node.title ? node.query : undefined;
    case 'web-fetch-tool-call':
      return node.url !== node.title ? node.url : undefined;
    case 'mcp-tool-call':
      return node.inputSummary ?? (node.server ? `${node.server} · ${node.tool}` : undefined);
    case 'tool-group':
      return undefined;
    default:
      return node.inputSummary;
  }
}

function collectToolActivities(nodes: readonly ToolNode[], out: AgentActivityEntry[]): void {
  for (const node of nodes) {
    if (node.kind === 'tool-group') {
      collectToolActivities(node.children, out);
      continue;
    }
    const detail = toolDetailOf(node);
    const title = node.title || node.kind;
    out.push({
      id: node.id,
      kind: node.status === 'error' ? 'error' : 'tool',
      title,
      ...(detail && detail !== title ? { detail } : {}),
      status: node.status,
    });
    if ('children' in node && node.children?.length) {
      collectToolActivities(node.children, out);
    }
  }
}

/** İşçi sohbetinin dökümünden canlı araç adımlarını ve son yanıtı çıkarır. */
export function extractWorkerTranscriptSnapshot(
  turns: readonly TranscriptTurn[]
): WorkerTranscriptSnapshot {
  const activities: AgentActivityEntry[] = [];
  let firstUserPrompt: string | undefined;
  let lastAssistantMessage: string | undefined;
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.kind === 'message') {
        if (!item.text.trim()) continue;
        if (item.role === 'user' && !firstUserPrompt) {
          firstUserPrompt = item.text;
        } else if (item.role === 'assistant') {
          lastAssistantMessage = item.text;
        }
      } else if (item.kind !== 'thinking') {
        if (item.kind === 'tool-group' && item.children.length === 0) {
          activities.push({
            id: item.id,
            kind: item.status === 'error' ? 'error' : 'tool',
            title: toolGroupDisplayLabel(item.children),
            status: item.status,
          });
        } else {
          collectToolActivities([item], activities);
        }
      }
    }
  }
  return {
    activities,
    ...(firstUserPrompt ? { firstUserPrompt } : {}),
    ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
  };
}

/**
 * Bir Orkestra / Ajan Takımı işçisini, sağ Görev Ayrıntıları panelindeki `AcpSubagentsPanel`
 * bileşeninin beklediği standart `AgentState` biçimine çevirir.
 */
export function orchestraWorkerToAgentState(params: {
  worker: OrchestraWorkerSummary;
  toolCallId?: string;
  spawnSummary?: string | null;
  liveStatus?: AgentStatus;
  liveTurns?: readonly TranscriptTurn[];
}): AgentState {
  const { worker, toolCallId, spawnSummary, liveStatus, liveTurns } = params;
  const phase = resolveOrchestraWorkerPhase(worker, liveStatus);
  const interrupted = worker.status === 'cancelled';
  const status: AgentState['status'] =
    phase === 'failed'
      ? 'failed'
      : phase === 'completed' || phase === 'unknown'
        ? 'completed'
        : 'running';

  const snapshot = liveTurns?.length ? extractWorkerTranscriptSnapshot(liveTurns) : null;
  const resolvedModel = worker.modelName?.trim() || worker.model?.trim() || undefined;
  const resolvedEffort = worker.effort?.trim() || undefined;
  const resolvedRole =
    formatOrchestraTeamRoleLabel(worker.teamRole) ?? worker.role?.trim() ?? undefined;
  const resolvedPrompt =
    worker.description?.trim() ||
    worker.reason?.trim() ||
    worker.title?.trim() ||
    snapshot?.firstUserPrompt?.trim() ||
    undefined;
  const resolvedSummary =
    snapshot?.lastAssistantMessage?.trim() ||
    worker.errorMessage?.trim() ||
    worker.report?.trim() ||
    undefined;

  return {
    agentId: worker.workerId,
    toolCallId: toolCallId ?? worker.workerId,
    launchTurnId: null,
    name: formatOrchestraWorkerDisplayName(worker, spawnSummary),
    status,
    startedAt: worker.createdAt,
    ...(worker.settledAt ? { completedAt: worker.settledAt } : {}),
    ...(interrupted ? { interrupted: true } : {}),
    ...(phase === 'unknown' ? { statusUnknown: true } : {}),
    ...(worker.providerId ? { provider: worker.providerId } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(resolvedRole ? { role: resolvedRole } : {}),
    ...(resolvedPrompt ? { prompt: resolvedPrompt } : {}),
    ...(resolvedSummary ? { summary: resolvedSummary } : {}),
    ...(snapshot && snapshot.activities.length > 0 ? { activities: snapshot.activities } : {}),
  };
}
