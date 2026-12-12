import type { AgentActivityEntry, AgentState } from '@orkestra/core/runtimes/acp/api/client';
import { useEffect, useState, type ComponentProps } from 'react';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { isSupersededConversation } from '@core/features/conversations/api/browser/handoff-visibility';
import { getAcpChatResourceManager } from '@core/features/conversations/browser/acp/acp-chat-resource-manager';
import { AcpSubagentsPanel } from '@core/features/conversations/browser/acp/acp-subagents-panel';
import {
  findToolNode,
  nativeSubagentName,
  toolFeedEntries,
  transcriptTurns,
} from '@core/features/conversations/browser/acp/subagent-activity';
import type { OrchestraSession } from '@core/features/orchestra/api/orchestra';
import {
  isAgentTeamWorkerTitle,
  isOrchestraWorkerActive,
  orchestraWorkerToAgentState,
} from '@core/features/orchestra/api/orchestra-subagent-adapter';
import { useConversations } from '@core/features/workbench/api/browser/task-composition-context';

export function useTaskAgentActivity(projectId: string, taskId: string) {
  const conversations = useConversations();
  const [orchestraSessions, setOrchestraSessions] = useState<OrchestraSession[]>([]);
  const allConversations = Array.from(conversations.conversations.values()).filter(
    (c) => !isSupersededConversation(c.data.id)
  );
  const primaryConversationIds = allConversations
    .filter((c) => !isAgentTeamWorkerTitle(c.data.title))
    .map((c) => c.data.id);
  const primaryConversationIdsKey = primaryConversationIds.join('|');
  const hasActivePrimarySession = allConversations.some(
    (c) => !isAgentTeamWorkerTitle(c.data.title) && conversations.isSessionActive(c.data.id)
  );
  const hasActiveOrchestraWorker = orchestraSessions.some((session) =>
    session.workers.some((worker) =>
      isOrchestraWorkerActive(worker, conversations.conversations.get(worker.workerId)?.status)
    )
  );
  const orchestraWorkerIds = orchestraSessions.flatMap((session) =>
    session.workers.map((worker) => worker.workerId)
  );
  const orchestraWorkerIdsKey = orchestraWorkerIds.join('|');

  // Görevdeki Orkestra / Ajan Takımı oturumlarını ve işçilerini izle;
  // aktif şef veya çalışan işçi varken düzenli yenileyerek alt ajan kartlarını canlı tut.
  useEffect(() => {
    const ids = primaryConversationIdsKey ? primaryConversationIdsKey.split('|') : [];
    if (ids.length === 0) {
      setOrchestraSessions([]);
      return;
    }
    let cancelled = false;
    let refreshing = false;
    const refresh = () => {
      if (cancelled || refreshing) return;
      refreshing = true;
      void getConversationsClient()
        .then((client) =>
          Promise.all(
            ids.map((conversationId) => client.orchestra.get({ conversationId }).catch(() => null))
          )
        )
        .then((results) => {
          if (cancelled) return;
          const next = results.filter((session): session is OrchestraSession => session !== null);
          setOrchestraSessions(next);
        })
        .catch(() => {})
        .finally(() => {
          refreshing = false;
        });
    };
    refresh();
    const shouldPoll = hasActivePrimarySession || hasActiveOrchestraWorker;
    if (!shouldPoll) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(refresh, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [primaryConversationIdsKey, hasActivePrimarySession, hasActiveOrchestraWorker]);

  // Görevdeki tüm ACP oturumlarından alt ajanları ve üretilen medyaları topla;
  // transkript düğümlerinden gerçek isim / canlı adım / prompt / yanıt bilgilerini zenginleştir.
  const acpManager = getAcpChatResourceManager(taskId, projectId);

  // Orkestra / Ajan Takımı işçilerinin kendi sohbet depolarını canlı izle ki
  // sağ alt ajan panelinde araç adımları ve yanıtlar normal alt ajanlar gibi canlı aksın.
  useEffect(() => {
    const workerIds = orchestraWorkerIdsKey ? orchestraWorkerIdsKey.split('|') : [];
    if (workerIds.length === 0) return;
    for (const workerId of workerIds) {
      const workerStore = acpManager.acquire(workerId);
      workerStore.bootstrap();
    }
    return () => {
      for (const workerId of workerIds) {
        acpManager.release(workerId);
      }
    };
  }, [acpManager, orchestraWorkerIdsKey]);

  const subagents: AgentState[] = [];
  const seenSubagentIds = new Set<string>();
  const cancelByAgentId = new Map<string, () => Promise<void> | void>();
  const allTurnGroups: Array<ReturnType<typeof transcriptTurns>> = [];
  for (const conv of allConversations) {
    const store = acpManager.get(conv.data.id);
    if (!store) continue;
    const turns = transcriptTurns(store.chatState.transcript.state);
    if (turns.length > 0) allTurnGroups.push(turns);
    if (store.agents.length === 0) continue;
    const parentEffort = store.effort ?? undefined;
    for (const agent of store.agents) {
      let node = agent.toolCallId ? findToolNode(turns, agent.toolCallId) : null;
      if (!node && agent.agentId) {
        for (const turn of turns) {
          for (const item of turn.items) {
            if (item.kind === 'spawn-subagent-tool-call' && item.agentId === agent.agentId) {
              node = item;
              break;
            }
          }
          if (node) break;
        }
      }
      let resolvedName = agent.name;
      let resolvedPrompt = agent.prompt?.trim() ? agent.prompt : undefined;
      let resolvedSummary = agent.summary?.trim() ? agent.summary : undefined;
      let resolvedActivities = agent.activities;
      const resolvedEffort = agent.effort?.trim() ? agent.effort : parentEffort;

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
          resolvedActivities = toolFeedEntries(node.children)
            .filter(
              (entry): entry is Extract<typeof entry, { kind: 'tool' }> => entry.kind === 'tool'
            )
            .map<AgentActivityEntry>((entry) => ({
              id: entry.id,
              kind: entry.status === 'error' ? 'error' : 'tool',
              title: entry.title,
              ...(entry.detail ? { detail: entry.detail } : {}),
              status: entry.status,
            }));
        }
      }

      const enriched: AgentState = {
        ...agent,
        name: resolvedName,
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        ...(resolvedPrompt ? { prompt: resolvedPrompt } : {}),
        ...(resolvedSummary ? { summary: resolvedSummary } : {}),
        ...(resolvedActivities ? { activities: resolvedActivities } : {}),
      };
      seenSubagentIds.add(enriched.agentId);
      subagents.push(enriched);
      const cancelFn = () => store.cancelSubagent(agent.agentId);
      cancelByAgentId.set(agent.agentId, cancelFn);
      if (agent.toolCallId) cancelByAgentId.set(agent.toolCallId, cancelFn);
    }
  }

  for (const session of orchestraSessions) {
    for (const worker of session.workers) {
      if (seenSubagentIds.has(worker.workerId)) continue;
      seenSubagentIds.add(worker.workerId);
      const workerStore = acpManager.get(worker.workerId);
      const liveTurns = workerStore
        ? transcriptTurns(workerStore.chatState.transcript.state)
        : undefined;
      const liveStatus = conversations.conversations.get(worker.workerId)?.status;
      const agentState = orchestraWorkerToAgentState({
        worker,
        liveStatus,
        liveTurns,
      });
      subagents.push(agentState);
      const conductorId = session.conversationId;
      const workerId = worker.workerId;
      cancelByAgentId.set(workerId, async () => {
        const client = await getConversationsClient();
        await client.orchestra.cancelWorker({ conversationId: conductorId, workerId });
      });
    }
  }
  return { subagents, cancelByAgentId, allTurnGroups };
}

export function TaskAgentsPanel(props: Omit<ComponentProps<typeof AcpSubagentsPanel>, 'embedded'>) {
  return <AcpSubagentsPanel {...props} embedded />;
}
