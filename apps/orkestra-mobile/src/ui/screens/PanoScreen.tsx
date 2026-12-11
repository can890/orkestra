import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildInbox, compactTime, inboxStatusLabel, type InboxRow } from '@/core/inbox';
import {
  mapHistoryPage,
  mapSessionState,
  mapWorkflowDefinitions,
  mapWorkflowRuns,
  type ConversationView,
  type PermissionView,
  type ProjectView,
  type SessionSummaryView,
  type WorkflowDefinitionView,
  type WorkflowRunView,
} from '@/core/mappers';
import { triggerHaptic } from '@/core/native-bridge';
import type { TaskSnoozes } from '@/core/task-snoozes';
import { TranscriptStore } from '@/core/transcript-store';
import { latestSpeakableAssistantText, voiceSpeech } from '@/core/voice-speech';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  REMOTE_TOPICS,
  describeCallError,
  isFreeChatProjectId,
  isUnsupportedProcedureError,
  topicOf,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { AutomationsView } from '../AutomationsView';
import { ErrorNote, Loading, providerDisplayName } from '../components';
import { useLive } from '../hooks';
import {
  CheckIcon,
  FolderIcon,
  LayoutGridIcon,
  MessageSquareIcon,
  PlayIcon,
  RefreshIcon,
  ShieldAlertIcon,
  SquareStopIcon,
  VolumeIcon,
  WorkflowIcon,
  XIcon,
} from '../icons';
import {
  Button,
  Chip,
  EmptyState,
  IconButton,
  Section,
  Sheet,
  StatusDot,
  TopBar,
  useScrolled,
} from '../kit';
import { MediaStudioView } from '../MediaStudioView';
import { ProviderAvatar } from '../ProviderBrand';
import type { HomeOpenTarget } from './HomeScreen';

type PanoSegment = 'agents' | 'workflows' | 'studio';
type FlowsSubTab = 'steps' | 'automations';

function newUuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function workflowRunStatusLabel(status: WorkflowRunView['status']): string {
  switch (status) {
    case 'running':
      return 'Çalışıyor';
    case 'completed':
      return 'Tamamlandı';
    case 'failed':
      return 'Başarısız';
    case 'cancelled':
      return 'İptal edildi';
  }
}

/**
 * Canlı Pano ekranı:
 * 1) Canlı — tüm projelerdeki onay bekleyen, çalışan ve yeni biten sohbetleri tek yerden yönetir.
 * 2) Akışlar — adım akışları ile zamanlı otomasyonlar ve kod iş akışlarını yönetir.
 * 3) Stüdyo — Google Colab üzerindeki Medya Stüdyosu görsel ve video üretim merkezi.
 */
export function PanoScreen(props: {
  api: RemoteApi;
  connected: boolean;
  hostName: string;
  projects: ProjectView[];
  conversations: ConversationView[];
  sessions: Record<string, SessionSummaryView>;
  snoozes: TaskSnoozes;
  agentNames: Record<string, string>;
  onOpenConversation: (target: HomeOpenTarget) => void;
  onOpenTask?: (projectId: string, taskId: string) => void;
}) {
  const [segment, setSegment] = useState<PanoSegment>('agents');
  const [flowsSubTab, setFlowsSubTab] = useState<FlowsSubTab>('steps');
  const [busyConvId, setBusyConvId] = useState<string | null>(null);
  const [speakingConvId, setSpeakingConvId] = useState<string | null>(null);
  const [actionNote, setActionNote] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const { scrolled, onScroll } = useScrolled();

  // İş akışları sekmesi durumu
  const [workflows, setWorkflows] = useState<WorkflowDefinitionView[]>([]);
  const [runs, setRuns] = useState<WorkflowRunView[]>([]);
  const [wfLoading, setWfLoading] = useState(false);
  const [wfError, setWfError] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [launchWf, setLaunchWf] = useState<WorkflowDefinitionView | null>(null);
  const [launchProjectId, setLaunchProjectId] = useState<string>('');
  const [launchInput, setLaunchInput] = useState('');
  const [launchAutoApprove, setLaunchAutoApprove] = useState(true);
  const [launching, setLaunching] = useState(false);

  const realProjects = useMemo(
    () => props.projects.filter((p) => !isFreeChatProjectId(p.id)),
    [props.projects]
  );

  const inbox = useMemo(
    () =>
      buildInbox({
        conversations: props.conversations,
        sessions: props.sessions,
        projects: props.projects,
        snoozes: props.snoozes,
        pinnedKeys: [],
        query: '',
        projectFilter: null,
        statusFilter: 'all',
        providerLabel: (id) => providerDisplayName(id, props.agentNames),
      }),
    [props.conversations, props.sessions, props.projects, props.snoozes, props.agentNames]
  );

  const recentFinished = useMemo(() => {
    const allOlder = [...inbox.pinned, ...inbox.groups.flatMap((g) => g.rows)];
    return allOlder.slice(0, 6);
  }, [inbox.pinned, inbox.groups]);

  const loadWorkflows = useCallback(async () => {
    if (!props.connected) return;
    setWfLoading(true);
    setWfError(null);
    try {
      const [defsRaw, runsRaw] = await Promise.all([
        props.api.call('conversations.workflows.list', undefined),
        props.api.call('conversations.workflows.listRuns', {}),
      ]);
      setWorkflows(mapWorkflowDefinitions(unwrapResult(defsRaw)));
      setRuns(mapWorkflowRuns(unwrapResult(runsRaw)));
    } catch (cause) {
      setWfError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setWfLoading(false);
    }
  }, [props.api, props.connected]);

  useEffect(() => {
    if (segment === 'workflows' && flowsSubTab === 'steps') {
      void loadWorkflows();
    }
  }, [segment, flowsSubTab, loadWorkflows]);

  const handleOpenTask = useCallback(
    (projectId: string, taskId: string) => {
      if (props.onOpenTask) {
        props.onOpenTask(projectId, taskId);
        return;
      }
      const match =
        props.conversations.find((c) => c.taskId === taskId && c.chatCapable) ??
        props.conversations.find((c) => c.projectId === projectId && c.chatCapable);
      if (!match) return;
      const proj = props.projects.find((p) => p.id === projectId);
      props.onOpenConversation({
        conversation: match,
        projectId,
        projectName: proj?.name ?? null,
        taskId: match.taskId,
        taskName: match.title,
        workspaceId: proj?.repositoryWorkspaceId ?? null,
      });
    },
    [props]
  );

  function openRow(row: InboxRow): void {
    props.onOpenConversation({
      conversation: row.primary,
      projectId: row.projectId,
      projectName: row.projectName,
      taskId: row.taskId,
      taskName: row.title,
      workspaceId: row.workspaceId,
    });
  }

  async function stopConversation(row: InboxRow): Promise<void> {
    if (busyConvId) return;
    triggerHaptic('warning');
    setBusyConvId(row.primary.id);
    setActionNote(null);
    try {
      unwrapResult(
        await props.api.call('conversations.acp.cancelTurn', {
          conversationId: row.primary.id,
        })
      );
      setActionNote({ tone: 'ok', text: `${row.title} durduruldu.` });
    } catch (cause) {
      setActionNote({ tone: 'err', text: describeCallError(cause) });
    } finally {
      setBusyConvId(null);
    }
  }

  async function speakLatestForRow(row: InboxRow): Promise<void> {
    if (speakingConvId) return;
    triggerHaptic('light');
    setSpeakingConvId(row.primary.id);
    setActionNote(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.acp.loadHistory', {
          conversationId: row.primary.id,
          limit: 20,
        })
      );
      const page = mapHistoryPage(raw);
      const store = new TranscriptStore();
      store.applyPage(page, true);
      const summary = latestSpeakableAssistantText(store.entries());
      if (!summary) {
        setActionNote({ tone: 'err', text: 'Bu sohbette okunacak asistan yanıtı bulunamadı.' });
        return;
      }
      await voiceSpeech.speak(props.api, row.primary.id, summary.text, {
        messageId: summary.id,
      });
    } catch (cause) {
      setActionNote({ tone: 'err', text: describeCallError(cause) });
    } finally {
      setSpeakingConvId(null);
    }
  }

  async function cancelWorkflowRun(runId: string): Promise<void> {
    if (cancellingRunId) return;
    triggerHaptic('warning');
    setCancellingRunId(runId);
    try {
      unwrapResult(await props.api.call('conversations.workflows.cancelRun', { runId }));
      void loadWorkflows();
    } catch (cause) {
      setWfError(describeCallError(cause));
    } finally {
      setCancellingRunId(null);
    }
  }

  async function startWorkflowRun(): Promise<void> {
    if (!launchWf || !launchProjectId || launching) return;
    triggerHaptic('medium');
    setLaunching(true);
    setWfError(null);
    try {
      const project = realProjects.find((p) => p.id === launchProjectId);
      const existingTaskConv = props.conversations.find(
        (c) => c.projectId === launchProjectId && c.taskId
      );
      let taskId = existingTaskConv?.taskId ?? '';
      if (!taskId) {
        taskId = newUuid();
        unwrapResult(
          await props.api.call('tasks.createTask', {
            id: taskId,
            projectId: launchProjectId,
            taskConfig: {
              version: '1',
              name: launchWf.name,
            },
            workspaceConfig: {
              version: '2',
              git: { kind: 'none' },
              workspace: project?.repositoryWorkspaceId
                ? { kind: 'repository-instance', workspaceId: project.repositoryWorkspaceId }
                : { kind: 'new-worktree' },
            },
          })
        );
      }
      unwrapResult(
        await props.api.call('conversations.workflows.startRun', {
          projectId: launchProjectId,
          taskId,
          workflowId: launchWf.id,
          input: launchInput.trim(),
          autoApprove: launchAutoApprove,
          maxConcurrency: 3,
          isolateWorktrees: true,
        })
      );
      setLaunchWf(null);
      setLaunchInput('');
      void loadWorkflows();
    } catch (cause) {
      setWfError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLaunching(false);
    }
  }

  // Yalnız şu an gerçekten onay/yanıt bekleyen ajanlar (eski hata kayıtları burada görünmez).
  const awaiting = [...inbox.pinned, ...inbox.groups.flatMap((g) => g.rows)].filter(
    (row) => row.status === 'permission' || row.status === 'question'
  );
  const liveTotal = awaiting.length + inbox.working.length;
  const runningWorkflowCount = runs.filter((r) => r.status === 'running').length;

  return (
    <main className="sv-screen pano-screen">
      <TopBar
        large
        scrolled={scrolled}
        title="Canlı Pano"
        subtitle={liveTotal > 0 ? `${liveTotal} aktif ajan · ${props.hostName}` : props.hostName}
        trailing={
          segment === 'workflows' && flowsSubTab === 'steps' ? (
            <IconButton label="Yenile" onClick={() => void loadWorkflows()}>
              <RefreshIcon size={20} />
            </IconButton>
          ) : null
        }
      />

      <div className="sv-scroll pano-scroll" onScroll={onScroll}>
        <div className="pano-seg" role="tablist" aria-label="Pano bölümleri">
          <button
            type="button"
            role="tab"
            aria-selected={segment === 'agents'}
            className={segment === 'agents' ? 'is-active' : ''}
            onClick={() => {
              triggerHaptic('light');
              setSegment('agents');
            }}
          >
            Canlı{liveTotal > 0 ? ` (${liveTotal})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={segment === 'workflows'}
            className={segment === 'workflows' ? 'is-active' : ''}
            onClick={() => {
              triggerHaptic('light');
              setSegment('workflows');
            }}
          >
            Akışlar{runningWorkflowCount > 0 ? ` (${runningWorkflowCount})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={segment === 'studio'}
            className={segment === 'studio' ? 'is-active' : ''}
            onClick={() => {
              triggerHaptic('light');
              setSegment('studio');
            }}
          >
            Stüdyo
          </button>
        </div>

        {actionNote ? (
          actionNote.tone === 'err' ? (
            <ErrorNote message={actionNote.text} />
          ) : (
            <div className="team-ok-note" role="status">
              {actionNote.text}
            </div>
          )
        ) : null}

        {segment === 'agents' ? (
          <>
            {awaiting.length === 0 && inbox.working.length === 0 && recentFinished.length === 0 ? (
              <EmptyState icon={<LayoutGridIcon size={32} />} title="Şu an aktif ajan yok">
                Bir sohbet veya Ajan Takımı başlattığında tüm onaylar, çalışan ajanlar ve hızlı
                kontroller burada toplanır.
              </EmptyState>
            ) : null}

            {awaiting.length > 0 ? (
              <Section
                title={
                  <>
                    <ShieldAlertIcon size={15} /> Onay ve Yanıt Bekleyenler
                  </>
                }
                count={awaiting.length}
                tone="warn"
              >
                <div className="pano-stack">
                  {awaiting.map((row) => (
                    <PanoAgentCard
                      key={row.key}
                      api={props.api}
                      row={row}
                      tone="warn"
                      agentNames={props.agentNames}
                      stopping={busyConvId === row.primary.id}
                      speaking={speakingConvId === row.primary.id}
                      showInlinePermission={row.status === 'permission'}
                      onOpen={() => openRow(row)}
                      onStop={() => void stopConversation(row)}
                      onSpeak={() => void speakLatestForRow(row)}
                    />
                  ))}
                </div>
              </Section>
            ) : null}

            {inbox.working.length > 0 ? (
              <Section
                title={
                  <>
                    <StatusDot status="working" /> Çalışan Ajanlar
                  </>
                }
                count={inbox.working.length}
                tone="accent"
              >
                <div className="pano-stack">
                  {inbox.working.map((row) => (
                    <PanoAgentCard
                      key={row.key}
                      api={props.api}
                      row={row}
                      tone="working"
                      agentNames={props.agentNames}
                      stopping={busyConvId === row.primary.id}
                      speaking={speakingConvId === row.primary.id}
                      showInlinePermission={false}
                      onOpen={() => openRow(row)}
                      onStop={() => void stopConversation(row)}
                      onSpeak={() => void speakLatestForRow(row)}
                    />
                  ))}
                </div>
              </Section>
            ) : null}

            {recentFinished.length > 0 ? (
              <Section title="Son Tamamlananlar" count={recentFinished.length}>
                <div className="pano-stack">
                  {recentFinished.map((row) => (
                    <PanoAgentCard
                      key={row.key}
                      api={props.api}
                      row={row}
                      tone="idle"
                      agentNames={props.agentNames}
                      stopping={busyConvId === row.primary.id}
                      speaking={speakingConvId === row.primary.id}
                      showInlinePermission={false}
                      onOpen={() => openRow(row)}
                      onStop={undefined}
                      onSpeak={() => void speakLatestForRow(row)}
                    />
                  ))}
                </div>
              </Section>
            ) : null}
          </>
        ) : null}

        {segment === 'workflows' ? (
          <>
            <div className="pano-sub-chips" role="tablist" aria-label="Akış türleri">
              <Chip selected={flowsSubTab === 'steps'} onClick={() => setFlowsSubTab('steps')}>
                Adım Akışları
              </Chip>
              <Chip
                selected={flowsSubTab === 'automations'}
                onClick={() => setFlowsSubTab('automations')}
              >
                Otomasyonlar & Kod
              </Chip>
            </div>

            {flowsSubTab === 'steps' ? (
              <>
                <ErrorNote message={wfError} />
                {wfLoading && workflows.length === 0 && runs.length === 0 ? (
                  <Loading label="İş akışları yükleniyor…" />
                ) : null}

                {runs.length > 0 ? (
                  <Section title="Çalışmalar" count={runs.length}>
                    <div className="pano-stack">
                      {runs.map((run) => {
                        const proj = props.projects.find((p) => p.id === run.projectId);
                        return (
                          <article key={run.id} className="pano-wf-card">
                            <div className="pano-card-head">
                              <span className="pano-wf-icon">
                                <WorkflowIcon size={18} />
                              </span>
                              <div className="pano-card-titles">
                                <strong>{run.workflowName}</strong>
                                <span>
                                  {workflowRunStatusLabel(run.status)}
                                  {proj ? ` · ${proj.name}` : ''}
                                </span>
                              </div>
                              {run.status === 'running' ? (
                                <Button
                                  variant="danger"
                                  size="sm"
                                  busy={cancellingRunId === run.id}
                                  leading={<SquareStopIcon size={12} />}
                                  onClick={() => void cancelWorkflowRun(run.id)}
                                >
                                  İptal
                                </Button>
                              ) : null}
                            </div>
                            <div className="pano-wf-steps">
                              {run.steps.map((step) => (
                                <span key={step.id} className={`pano-wf-step is-${step.status}`}>
                                  {step.id}
                                </span>
                              ))}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </Section>
                ) : null}

                {workflows.length > 0 ? (
                  <Section title="Kayıtlı İş Akışları" count={workflows.length}>
                    <div className="pano-stack">
                      {workflows.map((wf) => (
                        <article key={wf.id} className="pano-wf-card">
                          <div className="pano-card-head">
                            <span className="pano-wf-icon">
                              <WorkflowIcon size={18} />
                            </span>
                            <div className="pano-card-titles">
                              <strong>{wf.name}</strong>
                              <span>{wf.description || `${wf.steps.length} adım`}</span>
                            </div>
                            <Button
                              variant="primary"
                              size="sm"
                              leading={<PlayIcon size={13} />}
                              onClick={() => {
                                setLaunchWf(wf);
                                setLaunchProjectId(realProjects[0]?.id ?? '');
                                setLaunchInput('');
                              }}
                            >
                              Çalıştır
                            </Button>
                          </div>
                          <div className="pano-wf-steps">
                            {wf.steps.map((s) => (
                              <span key={s.id} className="pano-wf-step">
                                {s.id} · {providerDisplayName(s.agent, props.agentNames)}
                              </span>
                            ))}
                          </div>
                        </article>
                      ))}
                    </div>
                  </Section>
                ) : !wfLoading && !wfError ? (
                  <EmptyState icon={<WorkflowIcon size={32} />} title="Kayıtlı iş akışı yok">
                    Mac&apos;teki Sovra uygulamasında oluşturduğun çok adımlı iş akışları burada
                    görünür ve telefondan tek dokunuşla başlatılabilir.
                  </EmptyState>
                ) : null}
              </>
            ) : (
              <AutomationsView
                api={props.api}
                connected={props.connected}
                projects={realProjects}
                onOpenTask={handleOpenTask}
              />
            )}
          </>
        ) : null}

        {segment === 'studio' ? (
          <MediaStudioView api={props.api} connected={props.connected} />
        ) : null}
      </div>

      <Sheet
        open={launchWf !== null}
        onClose={() => {
          if (!launching) setLaunchWf(null);
        }}
        title={launchWf?.name ?? 'İş Akışını Çalıştır'}
        subtitle={launchWf ? `${launchWf.steps.length} adım` : undefined}
        footer={
          <Button
            variant="primary"
            size="lg"
            block
            busy={launching}
            disabled={!launchProjectId}
            leading={<PlayIcon size={16} />}
            onClick={() => void startWorkflowRun()}
          >
            İş Akışını Başlat
          </Button>
        }
      >
        <p className="sv-label">Proje</p>
        <div className="sv-chip-bar">
          {realProjects.map((project) => (
            <Chip
              key={project.id}
              selected={launchProjectId === project.id}
              leading={<FolderIcon size={14} />}
              onClick={() => setLaunchProjectId(project.id)}
            >
              {project.name}
            </Chip>
          ))}
        </div>
        <p className="sv-label" style={{ marginTop: 12 }}>
          Girdi / Talimat (isteğe bağlı)
        </p>
        <textarea
          className="sv-field"
          rows={3}
          value={launchInput}
          placeholder="İş akışına aktarılacak bağlam veya görev açıklaması…"
          onChange={(event) => setLaunchInput(event.target.value)}
        />
        <button
          type="button"
          className={`team-toggle-row${launchAutoApprove ? ' is-on' : ''}`}
          role="switch"
          aria-checked={launchAutoApprove}
          style={{ marginTop: 12 }}
          onClick={() => setLaunchAutoApprove((v) => !v)}
        >
          <span>
            <strong>Adımları otomatik onayla</strong>
            <small>İzole adımlar kullanıcı onayı beklemeden ilerler</small>
          </span>
          <span className="team-toggle-pill">{launchAutoApprove ? 'Açık' : 'Kapalı'}</span>
        </button>
      </Sheet>
    </main>
  );
}

function PanoAgentCard(props: {
  api: RemoteApi;
  row: InboxRow;
  tone: 'warn' | 'working' | 'idle';
  agentNames: Record<string, string>;
  stopping: boolean;
  speaking: boolean;
  showInlinePermission: boolean;
  onOpen: () => void;
  onStop?: () => void;
  onSpeak: () => void;
}) {
  const { row } = props;
  const place = row.isFreeChat ? 'Serbest sohbet' : (row.projectName ?? 'Proje');
  const statusText = inboxStatusLabel(row.status);
  const [resolvingOpt, setResolvingOpt] = useState<string | null>(null);

  const sessionState = useLive(
    props.api,
    props.showInlinePermission
      ? topicOf(REMOTE_TOPICS.sessionState, { conversationId: row.primary.id })
      : null,
    mapSessionState
  );
  const perm: PermissionView | undefined = sessionState.data?.permissions[0];

  async function resolveInlinePermission(optionId: string): Promise<void> {
    if (!perm || resolvingOpt) return;
    triggerHaptic('medium');
    setResolvingOpt(optionId);
    try {
      unwrapResult(
        await props.api.call('conversations.acp.resolvePermission', {
          conversationId: row.primary.id,
          requestId: perm.requestId,
          optionId,
        })
      );
    } catch {
      // Başarısız olursa kullanıcı Sohbete Gir ile açabilir.
    } finally {
      setResolvingOpt(null);
    }
  }

  const allowOpt = perm?.options.find((o) => o.allow);
  const denyOpt = perm?.options.find((o) => !o.allow);

  return (
    <article
      className={`pano-card${props.tone === 'warn' ? ' is-warn' : ''}${
        props.tone === 'working' ? ' is-working' : ''
      }`}
    >
      <div className="pano-card-head">
        <ProviderAvatar providerId={row.primary.providerId} names={props.agentNames} />
        <div className="pano-card-titles">
          <strong>{row.title}</strong>
          <span>
            {props.tone === 'working' ? <StatusDot status="working" /> : null}
            {props.tone === 'warn' ? <StatusDot status="warn" /> : null}
            {statusText ? `${statusText} · ` : ''}
            {place} · {compactTime(row.lastAt)}
          </span>
        </div>
      </div>

      {perm ? (
        <div className="pano-perm-inline">
          <div className="pano-perm-text">
            <strong>{perm.title}</strong>
            {perm.detail ? <span>{perm.detail}</span> : null}
          </div>
          <div className="pano-perm-btns">
            {allowOpt ? (
              <Button
                variant="primary"
                size="sm"
                busy={resolvingOpt === allowOpt.optionId}
                disabled={Boolean(resolvingOpt)}
                leading={<CheckIcon size={14} />}
                onClick={() => void resolveInlinePermission(allowOpt.optionId)}
              >
                İzin Ver
              </Button>
            ) : null}
            {denyOpt ? (
              <Button
                variant="danger"
                size="sm"
                busy={resolvingOpt === denyOpt.optionId}
                disabled={Boolean(resolvingOpt)}
                leading={<XIcon size={14} />}
                onClick={() => void resolveInlinePermission(denyOpt.optionId)}
              >
                Reddet
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="pano-card-actions">
        {props.onStop ? (
          <Button
            variant="danger"
            size="sm"
            busy={props.stopping}
            leading={<SquareStopIcon size={12} />}
            onClick={props.onStop}
          >
            Durdur
          </Button>
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          busy={props.speaking}
          leading={<VolumeIcon size={14} />}
          onClick={props.onSpeak}
        >
          Dinle
        </Button>
        <Button
          variant="primary"
          size="sm"
          leading={<MessageSquareIcon size={14} />}
          onClick={props.onOpen}
        >
          Sohbete Gir
        </Button>
      </div>
    </article>
  );
}
