import type { AgentActivityEntry } from '@orkestra/core/runtimes/acp/api/client';
import { Markdown } from '@orkestra/ui/react/components';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Eye,
  Loader2,
  Maximize2,
  Square,
  X,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';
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
  formatCleanSubagentName,
  formatEffortLabel,
  formatElapsed,
  formatModelLabel,
  formatSubagentMetaLine,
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
        'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border px-2 text-[11px] font-medium transition-colors outline-none',
        isOpen
          ? 'bg-background-2 text-foreground'
          : 'bg-background-2/80 text-foreground-muted hover:bg-background-2 hover:text-foreground'
      )}
    >
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground-muted" />
      <Eye className="size-3 shrink-0 opacity-75" />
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
        className="mx-2.5 mt-1 mb-1.5 flex shrink-0 items-center justify-between gap-2 rounded-xl border border-border bg-background-1 px-3 py-2 text-xs text-foreground-muted shadow-sm"
      >
        <span className="flex items-center gap-2 truncate">
          <Eye className="size-3.5 shrink-0 text-foreground-passive" />
          <span className="truncate">Bu sohbette izlenecek alt ajan kaydı bulunamadı.</span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Mini izleyiciyi kapat"
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-background-2 hover:text-foreground"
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

  const displayName = formatCleanSubagentName(activeAgent.name) || 'Alt ajan';
  const aiDisplayName = activeAgent.providerName || providerLabel(activeAgent.provider);
  const modelDisplay = formatModelLabel(activeAgent.model);
  const slugEffort = activeAgent.model?.trim().match(/-(low|medium|high|xhigh|max|ultra)$/i)?.[1];
  const resolvedEffort = activeAgent.effort?.trim() || slugEffort;
  const rawEffortDisplay = formatEffortLabel(resolvedEffort);
  const effortAlreadyInModel = Boolean(
    modelDisplay &&
      rawEffortDisplay &&
      (modelDisplay
        .toLocaleLowerCase('tr-TR')
        .endsWith(`(${rawEffortDisplay.toLocaleLowerCase('tr-TR')})`) ||
        (resolvedEffort &&
          modelDisplay
            .toLocaleLowerCase('tr-TR')
            .endsWith(`(${resolvedEffort.toLocaleLowerCase('tr-TR')})`)))
  );
  const effortDisplay = effortAlreadyInModel ? null : rawEffortDisplay;
  const difficultyDisplay = formatDifficultyLabel(activeAgent.difficulty);
  const { prompt, taskText } = resolvePromptText(activeAgent);
  const missionLine = summarizeMissionLine(taskText, displayName);
  const isLongPrompt = Boolean(
    taskText && (taskText.length > 130 || taskText.split('\n').length > 2)
  );
  const collapsedMeta = formatSubagentMetaLine(
    activeAgent.provider,
    activeAgent.model,
    activeAgent.effort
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

  const statusInfo = isRunning
    ? { label: 'Çalışıyor', dot: 'animate-pulse bg-foreground/75' }
    : isFailed
      ? { label: 'Hata', dot: 'bg-rose-400/90' }
      : isInterrupted
        ? { label: 'Durduruldu', dot: 'bg-foreground-passive/60' }
        : { label: 'Tamamlandı', dot: 'bg-emerald-500/80' };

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
          className="mx-2.5 mt-1 mb-1.5 flex shrink-0 items-center gap-2 rounded-xl border border-border bg-background-1 px-2.5 py-1.5 shadow-xs"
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
              {displayName}
            </span>
            {collapsedMeta ? (
              <span className="hidden shrink-0 text-[10.5px] text-foreground-passive sm:inline">
                {collapsedMeta}
              </span>
            ) : null}
            {liveStepLine && isRunning ? (
              <span className="hidden min-w-0 truncate text-[10.5px] text-foreground-muted md:inline">
                · {liveStepLine}
              </span>
            ) : null}
          </button>

          <div className="flex shrink-0 items-center gap-1">
            {watchAgents.length > 1 ? (
              <span className="rounded-md bg-background-2 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-foreground-passive">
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
              className="flex size-5 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-background-2 hover:text-foreground"
            >
              <ChevronDown className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Kapat (Esc)"
              aria-label="Mini izleyiciyi kapat"
              className="flex size-5 cursor-pointer items-center justify-center rounded-md text-foreground-passive hover:bg-background-2 hover:text-foreground"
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
        className="mx-2.5 mt-1 mb-1.5 flex max-h-[48%] shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-background-1 shadow-md"
      >
        {/* Üst çubuk: Sade göz ikonu + çoklu ajan sekmeleri + kontroller */}
        <header className="flex shrink-0 items-center gap-1.5 border-b border-border/70 bg-background-2/40 px-2.5 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <Eye className="mr-0.5 size-3.5 shrink-0 text-foreground-passive" aria-hidden />

            {watchAgents.length > 1 ? (
              watchAgents.map((item) => {
                const isSelected = item.watchKey === activeAgent.watchKey;
                const itemRunning = item.status === 'running';
                const itemFailed = item.status === 'failed' && !item.interrupted;
                const itemName = formatCleanSubagentName(item.name) || 'Alt ajan';
                return (
                  <button
                    key={item.watchKey}
                    type="button"
                    onClick={() => onSelectKey(item.watchKey)}
                    title={`${itemName} (${item.providerName || providerLabel(item.provider)})`}
                    className={cn(
                      'inline-flex max-w-[150px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] transition-colors',
                      isSelected
                        ? 'border-border bg-background-2 font-medium text-foreground'
                        : 'border-transparent text-foreground-muted hover:bg-background-2/60 hover:text-foreground'
                    )}
                  >
                    <span
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        itemRunning
                          ? 'animate-pulse bg-foreground/75'
                          : itemFailed
                            ? 'bg-rose-400/90'
                            : 'bg-emerald-500/80'
                      )}
                    />
                    <span className="truncate">{itemName}</span>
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
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-background-2 hover:text-foreground"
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
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-rose-500/15 hover:text-rose-400 disabled:opacity-40"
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
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-background-2 hover:text-foreground"
            >
              <Maximize2 className="size-3" />
            </button>
            <button
              type="button"
              onClick={onToggleCollapsed}
              title="Şerit moduna küçült"
              aria-label="Şerit moduna küçült"
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-background-2 hover:text-foreground"
            >
              <ChevronUp className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Kapat (Esc)"
              aria-label="Mini izleyiciyi kapat"
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground-passive transition-colors hover:bg-background-2 hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </header>

        {/* Gövde: Kimlik + tek sakin meta satırı + kompakt görev + canlı adımlar/yanıt */}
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
                  title={displayName}
                >
                  {displayName}
                </h3>
                <div className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-foreground-passive">
                  <span className="inline-flex items-center gap-1">
                    <span className={`size-1.5 rounded-full ${statusInfo.dot}`} />
                    <span>{statusInfo.label}</span>
                  </span>
                  {elapsed && (isRunning || elapsed !== '0s') ? (
                    <>
                      <span className="opacity-40">·</span>
                      <span className="font-mono tabular-nums">{elapsed}</span>
                    </>
                  ) : null}
                </div>
              </div>

              {/* Tek, sade ve sakin meta satırı */}
              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-foreground-muted">
                <span data-testid="mini-watch-provider" title="Çalışan yapay zeka">
                  {aiDisplayName}
                </span>

                {modelDisplay ? (
                  <>
                    <span className="text-foreground-passive/60">·</span>
                    <span
                      data-testid="mini-watch-model"
                      className="max-w-[200px] truncate"
                      title={
                        activeAgent.modelInherited
                          ? 'Model (ana oturumdan devralındı)'
                          : 'Alt ajan modeli'
                      }
                    >
                      {modelDisplay}
                    </span>
                  </>
                ) : null}

                {effortDisplay ? (
                  <>
                    <span className="text-foreground-passive/60">·</span>
                    <span
                      data-testid="mini-watch-effort"
                      title={
                        activeAgent.effortInherited
                          ? 'Düşünme eforu (ana oturumdan devralındı)'
                          : 'Düşünme eforu'
                      }
                    >
                      {effortDisplay}
                    </span>
                  </>
                ) : null}

                {difficultyDisplay ? (
                  <>
                    <span className="text-foreground-passive/60">·</span>
                    <span className="text-foreground-passive">{difficultyDisplay}</span>
                  </>
                ) : null}

                {activeAgent.role ? (
                  <>
                    <span className="text-foreground-passive/60">·</span>
                    <span className="text-foreground-passive">{activeAgent.role}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>

          {/* 2) Kompakt Görev Özeti (varsayılan 1–2 satır, isteğe bağlı açılır) */}
          {taskText ? (
            <div
              data-testid="mini-watch-task"
              className="rounded-lg border border-border/60 bg-background-2/40 px-2.5 py-1.5"
            >
              <div className="mb-0.5 flex items-center justify-between gap-2">
                <span className="text-[10.5px] font-medium text-foreground-passive">Görev</span>
                <div className="flex items-center gap-1">
                  {isLongPrompt ? (
                    <button
                      type="button"
                      onClick={() => setPromptExpanded((v) => !v)}
                      className="cursor-pointer rounded px-1 py-0.5 text-[10.5px] font-medium text-foreground-muted transition-colors hover:bg-background-2 hover:text-foreground"
                    >
                      {promptExpanded ? 'Daralt' : 'Tamamını gör'}
                    </button>
                  ) : null}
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
                      className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[10px] text-foreground-passive transition-colors hover:bg-background-2 hover:text-foreground"
                    >
                      {copiedPrompt ? (
                        <Check className="size-2.5 text-emerald-500" />
                      ) : (
                        <Copy className="size-2.5" />
                      )}
                    </button>
                  ) : null}
                </div>
              </div>

              {promptExpanded ? (
                <div className="text-[11.5px] leading-[1.52] break-words text-foreground/85 select-text [&_*:last-child]:mb-0 [&_code]:rounded [&_code]:bg-background-2 [&_code]:px-1 [&_code]:text-[10.5px]">
                  <Markdown
                    content={taskText}
                    variant="compact"
                    allowHtml={false}
                    onOpenLink={openLink}
                  />
                </div>
              ) : (
                <p className="line-clamp-2 text-[11.5px] leading-[1.45] break-words text-foreground/85 select-text">
                  {missionLine ?? taskText}
                </p>
              )}
            </div>
          ) : null}

          {/* 3) Canlı durum satırı + açılabilir adımlar */}
          {isRunning ? (
            <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-background-2/50 px-2.5 py-1.5 text-[11px] text-foreground-muted">
              <Loader2 className="size-3 shrink-0 animate-spin text-foreground-muted" />
              <span className="min-w-0 flex-1 truncate">
                {liveStepLine
                  ? `${normalizedSteps.length} adım · ${liveStepLine}`
                  : 'Alt ajan çalışıyor…'}
              </span>
            </div>
          ) : null}

          {effectiveActivities.length > 0 ? (
            <SubagentStepsSection
              key={activeAgent.watchKey}
              activities={effectiveActivities}
              compact
              defaultOpen={isRunning}
            />
          ) : null}

          {/* 4) Kısa yanıt / sonuç önizlemesi */}
          {effectiveSummary ? (
            <div
              className={cn(
                'rounded-lg border px-2.5 py-2 text-[11.5px] leading-[1.52]',
                isFailed
                  ? 'border-rose-500/25 bg-rose-500/[0.05] text-foreground/90'
                  : 'border-border/60 bg-background-2/30 text-foreground/90'
              )}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-[10.5px] font-medium text-foreground-passive">
                  {isFailed ? 'Hata' : isRunning ? 'Canlı çıktı' : 'Sonuç'}
                </span>
                <button
                  type="button"
                  onClick={() => setExpandedModalIndex(activeIndex)}
                  className="cursor-pointer text-[10.5px] font-medium text-foreground-muted transition-colors hover:text-foreground hover:underline"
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
