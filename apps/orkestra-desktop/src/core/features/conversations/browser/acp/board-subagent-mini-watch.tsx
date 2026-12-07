import type { AgentActivityEntry } from '@orkestra/core/runtimes/acp/api/client';
import { Markdown } from '@orkestra/ui/react/components';
import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  Gauge,
  Loader2,
  Maximize2,
  Square,
  X,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';
import { AgentIcon } from '@core/features/agents/contributions/browser/agent-icon';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { cn } from '@core/primitives/styling/browser/cn';
import { getAcpChatResourceManager } from './acp-chat-resource-manager';
import type { AcpChatStore } from './acp-chat-store';
import {
  AgentAvatar,
  SubagentExpandedModal,
  SubagentStepsSection,
  cleanSubagentText,
  formatEffortLabel,
  formatElapsed,
  formatModelLabel,
  normalizeSubagentSteps,
  providerLabel,
  resolvePromptText,
  summarizeMissionLine,
} from './acp-subagents-panel';
import {
  collectBoardWatchAgents,
  findMatchingWatchKey,
  formatDifficultyLabel,
  type BoardWatchAgent,
} from './board-subagent-watch-model';
import { transcriptFeed, transcriptTurns, type SubagentFeedEntry } from './subagent-activity';
import type { OrchestraWorkerLinks } from './subagent-side-panel';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_POLL_MS = 900;

/**
 * Orkestra işçisi seçiliyken işçinin kendi sohbet deposunu canlı okuyup
 * araç adımlarını ve son yanıtını döndürür.
 */
function useWorkerLiveSnapshot(
  projectId: string,
  taskId: string,
  workerId: string | undefined
): { activities: AgentActivityEntry[]; summary?: string } {
  const [workerStore, setWorkerStore] = useState<AcpChatStore | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!workerId) {
      setWorkerStore(null);
      return;
    }
    const manager = getAcpChatResourceManager(taskId, projectId);
    const acquired = manager.acquire(workerId);
    acquired.bootstrap();
    setWorkerStore(acquired);
    return () => {
      setWorkerStore(null);
      manager.release(workerId);
    };
  }, [projectId, taskId, workerId]);

  useEffect(() => {
    if (!workerStore) return;
    const timer = window.setInterval(() => setTick((t) => (t + 1) % 100_000), LIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [workerStore]);

  return useMemo(() => {
    if (!workerStore) return { activities: [] };
    const feed: SubagentFeedEntry[] = transcriptFeed(
      transcriptTurns(workerStore.chatState.transcript.state)
    );
    const activities: AgentActivityEntry[] = [];
    let lastAssistantMessage: string | undefined;
    for (const entry of feed) {
      if (entry.kind === 'tool') {
        activities.push({
          id: entry.id,
          kind: entry.status === 'error' ? 'error' : 'tool',
          title: entry.title,
          ...(entry.detail ? { detail: entry.detail } : {}),
          status: entry.status,
        });
      } else if (entry.kind === 'message' && entry.role === 'assistant') {
        lastAssistantMessage = entry.text;
      }
    }
    return {
      activities,
      ...(lastAssistantMessage ? { summary: lastAssistantMessage } : {}),
    };
    // tick periyodik güncellemeyi tetikler.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [workerStore, tick]);
}

/** Pano karosu üst şeridinde alt ajan mini izleyicisini açıp kapatan kompakt düğme. */
export function BoardSubagentHeaderPill({
  runningCount,
  isOpen,
  onToggle,
}: {
  totalCount?: number;
  runningCount: number;
  isOpen: boolean;
  onToggle: () => void;
}) {
  if (runningCount <= 0) return null;
  const label = `${runningCount} aktif · İzle`;

  return (
    <button
      type="button"
      data-testid="board-mini-watch-toggle"
      onClick={onToggle}
      title={isOpen ? 'Mini izlemeyi kapat' : 'Alt ajanları mini modda izle'}
      aria-pressed={isOpen}
      className={cn(
        'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-colors outline-none',
        isOpen
          ? 'border-sky-400/45 bg-sky-500/15 text-sky-200'
          : 'border-sky-500/35 bg-sky-500/10 text-sky-200 hover:bg-sky-500/20'
      )}
    >
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
      <Eye className="size-3 shrink-0 opacity-80" />
      <span className="truncate @max-[24rem]:hidden">{label}</span>
      <span className="hidden tabular-nums @max-[24rem]:inline">{runningCount}</span>
    </button>
  );
}

/**
 * Yalnızca Pano görünümüne özel, karonun üst kenarına (header'ın hemen altına) oturan
 * mini alt ajan izleme kokpiti. Sohbet akışını ve yazı kutusunu engellemeden çalışan
 * yapay zekâyı, modelini, eforunu, görevini ve canlı adımlarını gösterir.
 */
export const BoardSubagentMiniWatch = observer(function BoardSubagentMiniWatch({
  store,
  providerId,
  providerName,
  orchestraLinks,
  selectedKey,
  collapsed,
  onSelectKey,
  onToggleCollapsed,
  onClose,
}: {
  store: AcpChatStore;
  providerId?: string;
  providerName?: string;
  orchestraLinks: OrchestraWorkerLinks;
  selectedKey: string | null;
  collapsed: boolean;
  onSelectKey: (key: string) => void;
  onToggleCollapsed: () => void;
  onClose: () => void;
}) {
  const openLink = useMarkdownLinkOpener();
  const [liveTick, setLiveTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [expandedModalIndex, setExpandedModalIndex] = useState<number | null>(null);

  const parentModel = store.model
    ? (store.modelOptions?.[store.model]?.name ?? store.model)
    : undefined;
  const parentEffort = store.effort ?? undefined;

  const watchAgents: BoardWatchAgent[] = useMemo(() => {
    const turns = transcriptTurns(store.chatState.transcript.state);
    return collectBoardWatchAgents({
      agents: store.agents,
      turns,
      parent: {
        providerId,
        providerName,
        model: parentModel,
        effort: parentEffort,
      },
      orchestra: orchestraLinks,
    });
    // liveTick ve orchestraLinks.key transkript/durum değişimlerini canlı yeniler.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [store, store.agents, providerId, providerName, parentModel, parentEffort, orchestraLinks.key, liveTick]);

  const runningCount = useMemo(
    () => watchAgents.filter((agent) => agent.status === 'running').length,
    [watchAgents]
  );

  // Canlı alt ajan varken hem transkript adımlarını hem süre sayacını tazele
  useEffect(() => {
    if (runningCount === 0) return;
    const timer = window.setInterval(() => {
      setLiveTick((t) => (t + 1) % 100_000);
      setNow(Date.now());
    }, LIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [runningCount]);

  const activeKey = findMatchingWatchKey(watchAgents, selectedKey);
  const activeIndex = activeKey ? watchAgents.findIndex((a) => a.watchKey === activeKey) : -1;
  const activeAgent = activeIndex >= 0 ? watchAgents[activeIndex] ?? null : null;

  useEffect(() => {
    setPromptExpanded(false);
    setCopiedPrompt(false);
    setStopping(false);
  }, [activeAgent?.watchKey]);

  // Modal açık değilken Esc mini izleyiciyi kapatır
  useEffect(() => {
    if (expandedModalIndex !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expandedModalIndex, onClose]);

  const workerLive = useWorkerLiveSnapshot(
    store.projectId,
    store.taskId,
    activeAgent?.source === 'orchestra-worker' ? activeAgent.workerId : undefined
  );

  if (!activeAgent) {
    return (
      <section
        data-testid="board-mini-watch"
        aria-label="Pano mini alt ajan izleyici"
        className="mx-2.5 mt-1 mb-1.5 flex shrink-0 items-center justify-between gap-2 rounded-xl border border-white/[0.09] bg-[#0e1016]/95 px-3 py-2 text-xs text-foreground-muted shadow-lg"
      >
        <span className="flex items-center gap-2 truncate">
          <Eye className="size-3.5 shrink-0 text-sky-400" />
          <span className="truncate">Bu sohbette izlenecek alt ajan kaydı bulunamadı.</span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Mini izleyiciyi kapat"
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </section>
    );
  }

  const effectiveActivities =
    activeAgent.source === 'orchestra-worker' && workerLive.activities.length > 0
      ? workerLive.activities
      : (activeAgent.activities ?? []);
  const effectiveSummary = cleanSubagentText(
    activeAgent.source === 'orchestra-worker'
      ? (workerLive.summary ?? activeAgent.summary)
      : activeAgent.summary
  );
  const normalizedSteps = normalizeSubagentSteps(effectiveActivities);
  const lastStep = normalizedSteps[normalizedSteps.length - 1];

  const isRunning = activeAgent.status === 'running';
  const isInterrupted = activeAgent.status === 'failed' && activeAgent.interrupted === true;
  const isFailed = activeAgent.status === 'failed' && !isInterrupted;
  const elapsed = formatElapsed(activeAgent.startedAt, activeAgent.completedAt, isRunning, now);

  const aiDisplayName = activeAgent.providerName || providerLabel(activeAgent.provider);
  const modelDisplay = formatModelLabel(activeAgent.model);
  const effortDisplay = formatEffortLabel(activeAgent.effort);
  const difficultyDisplay = formatDifficultyLabel(activeAgent.difficulty);
  const { prompt, taskText } = resolvePromptText(activeAgent);
  const missionLine = summarizeMissionLine(taskText, activeAgent.name);
  const isLongPrompt = Boolean(
    taskText && (taskText.length > 165 || taskText.split('\n').length > 3)
  );

  const canCancel =
    isRunning &&
    (activeAgent.source === 'orchestra-worker'
      ? Boolean(activeAgent.workerId)
      : activeAgent.detached !== true && UUID_RE.test(activeAgent.agentId));

  const handleStop = async () => {
    if (!canCancel || stopping) return;
    setStopping(true);
    try {
      if (activeAgent.source === 'orchestra-worker' && activeAgent.workerId) {
        const client = await getConversationsClient();
        await client.orchestra.cancelWorker({
          conversationId: store.conversationId,
          workerId: activeAgent.workerId,
        });
      } else {
        await store.cancelSubagent(activeAgent.agentId);
      }
    } finally {
      setStopping(false);
    }
  };

  const openWorkerInSplit = () => {
    if (activeAgent.source !== 'orchestra-worker' || !activeAgent.workerId) return;
    getTaskComposition(store.projectId, store.taskId)?.paneLayout.open(
      'acp-chat',
      { conversationId: activeAgent.workerId },
      { preview: false, target: 'right' }
    );
  };

  const liveStepLine = lastStep
    ? lastStep.preview
      ? `${lastStep.label}: ${lastStep.preview}`
      : lastStep.label
    : null;

  const statusBadge = isRunning
    ? { label: 'Çalışıyor', cls: 'border-sky-400/30 bg-sky-500/15 text-sky-300' }
    : isFailed
      ? { label: 'Hata', cls: 'border-rose-400/30 bg-rose-500/15 text-rose-300' }
      : isInterrupted
        ? { label: 'Durduruldu', cls: 'border-white/[0.12] bg-white/[0.06] text-foreground-muted' }
        : { label: 'Tamamlandı', cls: 'border-emerald-400/30 bg-emerald-500/15 text-emerald-300' };

  const modalAgents = watchAgents.map((item) =>
    item.watchKey === activeAgent.watchKey
      ? {
          ...item,
          activities: effectiveActivities,
          ...(effectiveSummary ? { summary: effectiveSummary } : {}),
        }
      : item
  );

  const modalPortal =
    expandedModalIndex !== null ? (
      <SubagentExpandedModal
        agents={modalAgents}
        selectedIndex={Math.min(expandedModalIndex, modalAgents.length - 1)}
        now={now}
        onSelectIndex={(idx) => {
          const target = modalAgents[idx];
          if (!target) return;
          setExpandedModalIndex(idx);
          onSelectKey(target.watchKey);
        }}
        onClose={() => setExpandedModalIndex(null)}
        onCancelSubagent={(runId) => store.cancelSubagent(runId)}
      />
    ) : null;

  // Tek satırlık kompakt şerit modu
  if (collapsed) {
    return (
      <>
        <section
          data-testid="board-mini-watch"
          data-collapsed="true"
          aria-label="Pano mini alt ajan izleyici"
          className="mx-2.5 mt-1 mb-1.5 flex shrink-0 items-center gap-2 rounded-xl border border-white/[0.1] bg-[#0d0f15]/95 px-2.5 py-1.5 shadow-[0_8px_24px_-10px_rgba(0,0,0,0.75)]"
        >
          <AgentAvatar
            provider={activeAgent.provider}
            status={activeAgent.status}
            interrupted={isInterrupted}
            size="sm"
          />
          <button
            type="button"
            onClick={onToggleCollapsed}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
            title="Mini izleyiciyi genişlet"
          >
            <span className="truncate text-[11.5px] font-medium text-foreground">
              {activeAgent.name}
            </span>
            <span className="hidden shrink-0 text-[10.5px] text-foreground-passive sm:inline">
              {[aiDisplayName, modelDisplay, effortDisplay ? `${effortDisplay} efor` : null]
                .filter(Boolean)
                .join(' · ')}
            </span>
            {liveStepLine && isRunning ? (
              <span className="hidden min-w-0 truncate text-[10.5px] text-sky-300/85 md:inline">
                — {liveStepLine}
              </span>
            ) : null}
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {watchAgents.length > 1 ? (
              <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-foreground-passive">
                {activeIndex + 1}/{watchAgents.length}
              </span>
            ) : null}
            {elapsed && (isRunning || elapsed !== '0s') ? (
              <span className="font-mono text-[10.5px] tabular-nums text-foreground-passive">
                {elapsed}
              </span>
            ) : null}
            <button
              type="button"
              onClick={onToggleCollapsed}
              title="Genişlet"
              aria-label="Mini izleyiciyi genişlet"
              className="flex size-5 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
            >
              <ChevronDown className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Kapat (Esc)"
              aria-label="Mini izleyiciyi kapat"
              className="flex size-5 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-white/[0.08] hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </section>
        {modalPortal}
      </>
    );
  }

  return (
    <>
      <section
        data-testid="board-mini-watch"
        data-collapsed="false"
        aria-label="Pano mini alt ajan izleyici"
        className="mx-2.5 mt-1 mb-1.5 flex max-h-[48%] shrink-0 flex-col overflow-hidden rounded-xl border border-white/[0.1] bg-[#0c0e14]/95 shadow-[0_14px_34px_-14px_rgba(0,0,0,0.85)] backdrop-blur-md"
      >
        {/* Üst çubuk: Mini İzleme + Çoklu ajan sekmeleri + Kontroller */}
        <header className="flex shrink-0 items-center gap-1.5 border-b border-white/[0.07] bg-white/[0.02] px-2.5 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <span className="inline-flex shrink-0 items-center gap-1 pr-1 text-[10.5px] font-medium tracking-wide text-sky-300/90 uppercase">
              <Eye className="size-3" />
              <span>İzle</span>
            </span>

            {watchAgents.length > 1 ? (
              watchAgents.map((item) => {
                const isSelected = item.watchKey === activeAgent.watchKey;
                const itemRunning = item.status === 'running';
                const itemFailed = item.status === 'failed' && !item.interrupted;
                return (
                  <button
                    key={item.watchKey}
                    type="button"
                    onClick={() => onSelectKey(item.watchKey)}
                    title={`${item.name} (${item.providerName || providerLabel(item.provider)})`}
                    className={cn(
                      'inline-flex max-w-[140px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] transition-colors',
                      isSelected
                        ? 'border-sky-400/35 bg-sky-500/15 font-medium text-foreground'
                        : 'border-white/[0.06] bg-white/[0.025] text-foreground-muted hover:bg-white/[0.06] hover:text-foreground'
                    )}
                  >
                    <span
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        itemRunning
                          ? 'animate-pulse bg-sky-400'
                          : itemFailed
                            ? 'bg-rose-400'
                            : 'bg-emerald-400'
                      )}
                    />
                    <span className="truncate">{item.name}</span>
                  </button>
                );
              })
            ) : (
              <span className="truncate text-[11px] text-foreground-passive">
                {activeAgent.role?.trim() || 'Alt ajan'}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {activeAgent.source === 'orchestra-worker' && activeAgent.workerId ? (
              <button
                type="button"
                onClick={openWorkerInSplit}
                title="İşçi sohbetini sağ bölmede aç"
                aria-label="İşçi sohbetini sağ bölmede aç"
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
              >
                <ExternalLink className="size-3" />
              </button>
            ) : null}
            {canCancel ? (
              <button
                type="button"
                onClick={() => void handleStop()}
                disabled={stopping}
                title="Alt ajanı durdur"
                aria-label="Alt ajanı durdur"
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-rose-300/80 transition-colors hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-40"
              >
                {stopping ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Square className="size-2.5 fill-current" />
                )}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setExpandedModalIndex(activeIndex)}
              title="Büyük pencerede aç"
              aria-label="Büyük pencerede aç"
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
            >
              <Maximize2 className="size-3" />
            </button>
            <button
              type="button"
              onClick={onToggleCollapsed}
              title="Şerit moduna küçült"
              aria-label="Şerit moduna küçült"
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
            >
              <ChevronUp className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Kapat (Esc)"
              aria-label="Mini izleyiciyi kapat"
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-white/[0.08] hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </header>

        {/* Gövde: Kimlik + Yapay Zeka/Model/Efor rozetleri + Görev + Canlı adımlar/yanıt */}
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-2.5">
          {/* 1) Kimlik + Durum + Süre */}
          <div className="flex items-start gap-2.5">
            <AgentAvatar
              provider={activeAgent.provider}
              status={activeAgent.status}
              interrupted={isInterrupted}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <h3
                  className="truncate text-[12.5px] font-semibold text-foreground"
                  title={activeAgent.name}
                >
                  {activeAgent.name}
                </h3>
                <div className="flex shrink-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'rounded-full border px-1.5 py-px text-[10px] font-medium',
                      statusBadge.cls
                    )}
                  >
                    {statusBadge.label}
                  </span>
                  {elapsed && (isRunning || elapsed !== '0s') ? (
                    <span className="font-mono text-[10.5px] tabular-nums text-foreground-passive">
                      {elapsed}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* Yapay zeka · Model · Efor · Rol rozetleri */}
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span
                  data-testid="mini-watch-provider"
                  className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.045] px-1.5 py-0.5 text-[10.5px] font-medium text-foreground/90"
                  title="Çalışan yapay zeka"
                >
                  {activeAgent.provider ? (
                    <AgentIcon id={activeAgent.provider} size={11} />
                  ) : (
                    <Bot className="size-3 text-foreground-muted" />
                  )}
                  <span>{aiDisplayName}</span>
                </span>

                {modelDisplay ? (
                  <span
                    data-testid="mini-watch-model"
                    className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10.5px] text-foreground/85"
                    title={
                      activeAgent.modelInherited
                        ? 'Model (ana oturumdan devralındı)'
                        : 'Alt ajan modeli'
                    }
                  >
                    <Cpu className="size-2.5 text-sky-400/80" />
                    <span className="max-w-[190px] truncate">{modelDisplay}</span>
                  </span>
                ) : null}

                {effortDisplay ? (
                  <span
                    data-testid="mini-watch-effort"
                    className="inline-flex items-center gap-1 rounded-md border border-amber-400/20 bg-amber-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-200/90"
                    title={
                      activeAgent.effortInherited
                        ? 'Düşünme eforu (ana oturumdan devralındı)'
                        : 'Düşünme eforu'
                    }
                  >
                    <Gauge className="size-2.5 text-amber-300/85" />
                    <span>{effortDisplay} efor</span>
                  </span>
                ) : null}

                {difficultyDisplay ? (
                  <span className="inline-flex items-center rounded-md border border-white/[0.07] bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-foreground-muted">
                    {difficultyDisplay}
                  </span>
                ) : null}

                {activeAgent.role ? (
                  <span className="inline-flex items-center rounded-md border border-white/[0.07] bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-foreground-passive">
                    {activeAgent.role}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          {/* 2) Görev Kutusu */}
          {taskText ? (
            <div
              data-testid="mini-watch-task"
              className="rounded-lg border border-white/[0.07] bg-white/[0.035] px-2.5 py-2"
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold tracking-wider text-foreground-passive uppercase">
                  Görevi
                </span>
                {prompt ? (
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(prompt).then(() => {
                        setCopiedPrompt(true);
                        window.setTimeout(() => setCopiedPrompt(false), 1500);
                      });
                    }}
                    title="Görevi kopyala"
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[10px] text-foreground-passive transition-colors hover:bg-white/[0.07] hover:text-foreground"
                  >
                    {copiedPrompt ? (
                      <Check className="size-2.5 text-emerald-400" />
                    ) : (
                      <Copy className="size-2.5" />
                    )}
                  </button>
                ) : null}
              </div>

              {promptExpanded ? (
                <div className="text-[11.5px] leading-[1.52] break-words text-foreground/85 select-text [&_*:last-child]:mb-0 [&_code]:rounded [&_code]:bg-white/[0.08] [&_code]:px-1 [&_code]:text-[10.5px]">
                  <Markdown
                    content={taskText}
                    variant="compact"
                    allowHtml={false}
                    onOpenLink={openLink}
                  />
                </div>
              ) : (
                <p className="line-clamp-3 text-[11.5px] leading-[1.48] break-words text-foreground/85 select-text">
                  {missionLine ?? taskText}
                </p>
              )}

              {isLongPrompt ? (
                <button
                  type="button"
                  onClick={() => setPromptExpanded((v) => !v)}
                  className="mt-1 inline-flex cursor-pointer items-center text-[10.5px] font-medium text-sky-300/85 hover:text-sky-200 hover:underline"
                >
                  {promptExpanded ? 'Daralt' : 'Tamamını gör'}
                </button>
              ) : null}
            </div>
          ) : null}

          {/* 3) Canlı durum satırı + açılabilir adımlar */}
          {isRunning ? (
            <div className="flex items-center gap-2 rounded-lg border border-sky-400/15 bg-sky-500/[0.06] px-2.5 py-1.5 text-[11px] text-sky-100/90">
              <Loader2 className="size-3 shrink-0 animate-spin text-sky-400" />
              <span className="min-w-0 flex-1 truncate">
                {liveStepLine
                  ? `${normalizedSteps.length} adım · ${liveStepLine}`
                  : 'Alt ajan çalışıyor…'}
              </span>
            </div>
          ) : null}

          {effectiveActivities.length > 0 ? (
            <SubagentStepsSection activities={effectiveActivities} compact />
          ) : null}

          {/* 4) Kısa yanıt / sonuç önizlemesi */}
          {effectiveSummary ? (
            <div
              className={cn(
                'rounded-lg border px-2.5 py-2 text-[11.5px] leading-[1.52]',
                isFailed
                  ? 'border-rose-500/25 bg-rose-500/[0.06] text-rose-100/90'
                  : 'border-white/[0.06] bg-white/[0.02] text-foreground/85'
              )}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold tracking-wider text-foreground-passive uppercase">
                  {isFailed ? 'Hata' : isRunning ? 'Canlı çıktı' : 'Sonuç'}
                </span>
                <button
                  type="button"
                  onClick={() => setExpandedModalIndex(activeIndex)}
                  className="cursor-pointer text-[10.5px] font-medium text-sky-300/85 hover:text-sky-200 hover:underline"
                >
                  Detaylı aç
                </button>
              </div>
              <div className="line-clamp-4 break-words select-text [&_*:last-child]:mb-0">
                <Markdown
                  content={effectiveSummary}
                  variant="compact"
                  allowHtml={false}
                  onOpenLink={openLink}
                />
              </div>
            </div>
          ) : null}
        </div>
      </section>
      {modalPortal}
    </>
  );
});
