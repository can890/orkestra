import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ProjectView } from '@/core/mappers';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, Loading, relativeTime } from './components';
import {
  ClockIcon,
  ExternalLinkIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  RepeatIcon,
  ShieldAlertIcon,
  SquareStopIcon,
  WorkflowIcon,
  XIcon,
  ZapIcon,
} from './icons';
import { Button, EmptyState, IconButton, Section, Sheet } from './kit';

interface AutomationItem {
  id: string;
  projectId?: string;
  name: string;
  triggerConfig?: {
    expr: string;
    tz?: string;
  };
  conversationConfig?: {
    prompt: string;
    provider: string;
    title?: string;
    autoApprove: boolean;
    model?: string;
  };
  enabled: boolean;
  revision?: number;
  createdAt?: number;
  updatedAt?: number;
}

type AutomationRunStatus =
  | 'scheduled'
  | 'queued'
  | 'provisioning_workspace'
  | 'starting_session'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled';

interface AutomationRunItem {
  id: string;
  seq: number;
  automationId: string;
  status: AutomationRunStatus;
  triggerKind: 'cron' | 'manual';
  generatedName: string;
  scheduledAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  conversationId: string | null;
  error: {
    step: string;
    code: string;
    message?: string;
  } | null;
}

type CodeWorkflowRunStatus =
  | 'running'
  | 'waiting'
  | 'paused'
  | 'completed'
  | 'stopped'
  | 'skipped'
  | 'cancelled';

type CodeWorkflowEntryStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

interface CodeWorkflowEntry {
  name: string;
  kind: 'step' | 'agent' | 'ask' | 'sleep';
  status: CodeWorkflowEntryStatus;
  attempts: number;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
  question?: {
    title: string;
    choices: string[];
    data?: unknown;
    timeoutAt: number | null;
  };
}

interface CodeWorkflowRun {
  id: string;
  workflow: string;
  version: number;
  key: string;
  title: string | null;
  status: CodeWorkflowRunStatus;
  trigger: {
    kind: 'manual' | 'schedule' | 'webhook' | 'issue' | 'pull-request';
    detail: string | null;
  };
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
  reason: string | null;
  error: string | null;
  entries: CodeWorkflowEntry[];
}

interface CodeWorkflowDefinition {
  name: string;
  version: number;
  file: string;
  description: string | null;
  triggers: Array<{
    kind: 'schedule' | 'webhook' | 'issues' | 'pull-requests';
    label: string;
    nextAt: number | null;
  }>;
  latest: boolean;
}

interface CodeWorkflowStatus {
  enabled: boolean;
  folder: string;
  definitions: CodeWorkflowDefinition[];
  problems: Array<{ file: string; message: string; line: number | null }>;
}

type FlowsSubTab = 'automations' | 'code_workflows';

function isAutomationRunActive(status: AutomationRunStatus): boolean {
  return (
    status === 'scheduled' ||
    status === 'queued' ||
    status === 'provisioning_workspace' ||
    status === 'starting_session'
  );
}

function automationRunStatusLabel(status: AutomationRunStatus): string {
  switch (status) {
    case 'scheduled':
      return 'Planlandı';
    case 'queued':
      return 'Sırada';
    case 'provisioning_workspace':
      return 'Alan hazırlanıyor';
    case 'starting_session':
      return 'Çalışıyor';
    case 'done':
      return 'Tamamlandı';
    case 'failed':
      return 'Başarısız';
    case 'skipped':
      return 'Atlandı';
    case 'cancelled':
      return 'İptal edildi';
  }
}

function automationRunTone(status: AutomationRunStatus): string {
  if (isAutomationRunActive(status)) return 'is-live';
  if (status === 'done') return 'is-ok';
  if (status === 'failed') return 'is-danger';
  return '';
}

function codeRunStatusLabel(status: CodeWorkflowRunStatus): string {
  switch (status) {
    case 'running':
      return 'Çalışıyor';
    case 'waiting':
      return 'Yanıt bekliyor';
    case 'paused':
      return 'Duraklatıldı';
    case 'completed':
      return 'Tamamlandı';
    case 'stopped':
      return 'Durduruldu';
    case 'skipped':
      return 'Atlandı';
    case 'cancelled':
      return 'İptal edildi';
  }
}

function codeRunTone(status: CodeWorkflowRunStatus): string {
  if (status === 'running') return 'is-live';
  if (status === 'waiting' || status === 'paused') return 'is-warn';
  if (status === 'completed') return 'is-ok';
  if (status === 'stopped') return 'is-danger';
  return '';
}

function triggerKindLabel(kind: string): string {
  switch (kind) {
    case 'schedule':
      return 'Zamanlama';
    case 'webhook':
      return 'Webhook';
    case 'issue':
    case 'issues':
      return 'Issue';
    case 'pull-request':
    case 'pull-requests':
      return 'PR';
    default:
      return 'Elle';
  }
}

function formatTsRelative(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '';
  return relativeTime(new Date(ts).toISOString());
}

function formatScheduleSummary(expr?: string, tz?: string): string {
  if (!expr) return 'Elle / Webhook';
  const trimmed = expr.trim();
  if (!trimmed) return 'Elle / Webhook';
  return tz ? `${trimmed} · ${tz}` : trimmed;
}

export function AutomationsView(props: {
  api: RemoteApi;
  connected: boolean;
  projects: ProjectView[];
  onOpenTask?: (projectId: string, taskId: string) => void;
}) {
  const { api, connected, projects, onOpenTask } = props;

  const callRemote = useCallback(
    (path: string, input?: unknown) =>
      (api.call as (p: string, i: unknown) => Promise<unknown>)(path, input),
    [api]
  );

  const [subTab, setSubTab] = useState<FlowsSubTab>('automations');
  const [automations, setAutomations] = useState<AutomationItem[]>([]);
  const [runsByAutomation, setRunsByAutomation] = useState<Record<string, AutomationRunItem[]>>({});
  const [codeStatus, setCodeStatus] = useState<CodeWorkflowStatus | null>(null);
  const [codeRuns, setCodeRuns] = useState<CodeWorkflowRun[]>([]);

  const [loadingAuto, setLoadingAuto] = useState(false);
  const [loadingCode, setLoadingCode] = useState(false);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [okNote, setOkNote] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Kod akışı başlatma alt sayfası
  const [startDef, setStartDef] = useState<CodeWorkflowDefinition | null>(null);
  const [startInput, setStartInput] = useState('');
  const [startKey, setStartKey] = useState('');

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const loadAutomations = useCallback(async () => {
    if (!connected) return;
    setLoadingAuto(true);
    setAutoError(null);
    try {
      const raw = await callRemote('automations.list', {});
      const list = unwrapResult(raw);
      const items: AutomationItem[] = Array.isArray(list) ? (list as AutomationItem[]) : [];
      setAutomations(items);

      // Her otomasyonun son 5 koşusunu paralel çek
      const withProject = items.filter((item) => Boolean(item.projectId));
      const runEntries = await Promise.all(
        withProject.map(async (item): Promise<[string, AutomationRunItem[]]> => {
          try {
            const runsRaw = await callRemote('automations.listRuns', {
              projectId: item.projectId!,
              automationId: item.id,
              limit: 5,
            });
            const data = unwrapResult(runsRaw) as { runs?: AutomationRunItem[] } | AutomationRunItem[];
            const runs = Array.isArray(data) ? data : Array.isArray(data?.runs) ? data.runs : [];
            return [item.id, runs];
          } catch {
            return [item.id, []];
          }
        })
      );
      setRunsByAutomation(Object.fromEntries(runEntries));
    } catch (cause) {
      setAutoError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoadingAuto(false);
    }
  }, [callRemote, connected]);

  const loadCodeWorkflows = useCallback(async () => {
    if (!connected) return;
    setLoadingCode(true);
    setCodeError(null);
    try {
      const [stRaw, runsRaw] = await Promise.all([
        callRemote('conversations.codeWorkflows.status', undefined),
        callRemote('conversations.codeWorkflows.listRuns', { limit: 30 }),
      ]);
      const st = unwrapResult(stRaw) as CodeWorkflowStatus | null;
      const runs = unwrapResult(runsRaw);
      if (st && typeof st === 'object') setCodeStatus(st);
      if (Array.isArray(runs)) setCodeRuns(runs as CodeWorkflowRun[]);
    } catch (cause) {
      setCodeError(
        isUnsupportedProcedureError(cause) ? MAC_UPDATE_REQUIRED_NOTE : describeCallError(cause)
      );
    } finally {
      setLoadingCode(false);
    }
  }, [callRemote, connected]);

  useEffect(() => {
    if (!connected) return;
    void Promise.all([loadAutomations(), loadCodeWorkflows()]);
  }, [connected, loadAutomations, loadCodeWorkflows]);

  // Aktif koşu veya bekleyen onay varsa 5 sn'de bir yenile
  const hasActiveCodeRuns = useMemo(
    () => codeRuns.some((r) => r.status === 'running' || r.status === 'waiting'),
    [codeRuns]
  );
  const hasActiveAutoRuns = useMemo(
    () =>
      Object.values(runsByAutomation).some((runs) =>
        runs.some((r) => isAutomationRunActive(r.status))
      ),
    [runsByAutomation]
  );

  useEffect(() => {
    if (!connected) return;
    if (!hasActiveCodeRuns && !hasActiveAutoRuns) return;
    const timer = window.setInterval(() => {
      if (hasActiveCodeRuns) void loadCodeWorkflows();
      if (hasActiveAutoRuns) void loadAutomations();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [connected, hasActiveAutoRuns, hasActiveCodeRuns, loadAutomations, loadCodeWorkflows]);

  // Bekleyen soru / onay adımlarını en üste çıkar
  const pendingAsks = useMemo(() => {
    const out: Array<{ run: CodeWorkflowRun; entry: CodeWorkflowEntry }> = [];
    for (const run of codeRuns) {
      if (run.status !== 'waiting' && run.status !== 'running') continue;
      for (const entry of run.entries) {
        if (entry.kind === 'ask' && entry.status === 'waiting' && entry.question) {
          out.push({ run, entry });
        }
      }
    }
    return out;
  }, [codeRuns]);

  const latestDefinitions = useMemo(() => {
    const defs = codeStatus?.definitions ?? [];
    const latest = defs.filter((d) => d.latest);
    return latest.length > 0 ? latest : defs;
  }, [codeStatus]);

  const runAction = useCallback(
    async (key: string, fn: () => Promise<void>, target: 'auto' | 'code') => {
      triggerHaptic('light');
      setBusyKey(key);
      setOkNote(null);
      if (target === 'auto') setAutoError(null);
      else setCodeError(null);
      try {
        await fn();
      } catch (cause) {
        const msg = isUnsupportedProcedureError(cause)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(cause);
        if (target === 'auto') setAutoError(msg);
        else setCodeError(msg);
      } finally {
        setBusyKey(null);
      }
    },
    []
  );

  const handleStartAutomation = (item: AutomationItem) => {
    if (!item.projectId) return;
    void runAction(
      `auto-start:${item.id}`,
      async () => {
        unwrapResult(
          await callRemote('automations.startRun', {
            projectId: item.projectId!,
            automationId: item.id,
          })
        );
        setOkNote(`${item.name} başlatıldı.`);
        await loadAutomations();
      },
      'auto'
    );
  };

  const handleCancelAutomationRun = (item: AutomationItem, run: AutomationRunItem) => {
    if (!item.projectId) return;
    void runAction(
      `auto-cancel:${run.id}`,
      async () => {
        unwrapResult(
          await callRemote('automations.cancelRun', {
            projectId: item.projectId!,
            automationId: item.id,
            runId: run.id,
          })
        );
        setOkNote('Otomasyon koşusu durduruldu.');
        await loadAutomations();
      },
      'auto'
    );
  };

  const handleAdoptAutomationRun = (item: AutomationItem, run: AutomationRunItem) => {
    void runAction(
      `auto-adopt:${run.id}`,
      async () => {
        const res = unwrapResult(
          await callRemote('automations.adoptRun', {
            automationId: item.id,
            runId: run.id,
          })
        ) as { projectId?: string; taskId?: string } | null;
        if (res?.projectId && res?.taskId && onOpenTask) {
          onOpenTask(res.projectId, res.taskId);
        } else {
          setOkNote('Koşu göreve dönüştürüldü.');
        }
      },
      'auto'
    );
  };

  const handleAnswerAsk = (runId: string, entryName: string, choice: string) => {
    void runAction(
      `ask:${runId}:${entryName}:${choice}`,
      async () => {
        const res = unwrapResult(
          await callRemote('conversations.codeWorkflows.answer', {
            runId,
            name: entryName,
            choice,
          })
        ) as { ok?: boolean; error?: string } | null;
        if (res && res.ok === false) {
          throw new Error(res.error || 'Yanıt gönderilemedi.');
        }
        setOkNote(`Yanıt gönderildi: ${choice}`);
        await loadCodeWorkflows();
      },
      'code'
    );
  };

  const handleCodeRunControl = (runId: string, action: 'pause' | 'resume' | 'cancel') => {
    void runAction(
      `cw-${action}:${runId}`,
      async () => {
        const res = unwrapResult(
          await callRemote(`conversations.codeWorkflows.${action}`, { runId })
        ) as { ok?: boolean; error?: string } | null;
        if (res && res.ok === false) {
          throw new Error(res.error || 'İşlem tamamlanamadı.');
        }
        setOkNote(
          action === 'pause'
            ? 'Akış duraklatıldı.'
            : action === 'resume'
              ? 'Akış devam ettiriliyor.'
              : 'Akış iptal edildi.'
        );
        await loadCodeWorkflows();
      },
      'code'
    );
  };

  const handleStartCodeWorkflow = () => {
    if (!startDef) return;
    void runAction(
      `cw-start:${startDef.name}`,
      async () => {
        const trimmed = startInput.trim();
        let serializedInput = '';
        if (trimmed) {
          try {
            JSON.parse(trimmed);
            serializedInput = trimmed;
          } catch {
            // Düz metin girildiyse geçerli JSON dizgesi olarak sar.
            serializedInput = JSON.stringify(trimmed);
          }
        }
        const res = unwrapResult(
          await callRemote('conversations.codeWorkflows.start', {
            workflow: startDef.name,
            input: serializedInput,
            ...(startKey.trim() ? { key: startKey.trim() } : {}),
          })
        ) as { ok?: boolean; runId?: string; error?: string } | null;
        if (res && res.ok === false) {
          throw new Error(res.error || 'Kod iş akışı başlatılamadı.');
        }
        setStartDef(null);
        setStartInput('');
        setStartKey('');
        setOkNote(`${startDef.name} başlatıldı.`);
        await loadCodeWorkflows();
      },
      'code'
    );
  };

  const handleRefresh = () => {
    if (subTab === 'automations') void loadAutomations();
    else void loadCodeWorkflows();
  };

  const isRefreshing = subTab === 'automations' ? loadingAuto : loadingCode;

  return (
    <div className="aw-root">
      {/* Üst Mini Geçiş + Yenile */}
      <div className="ms-top-row">
        <div className="ms-seg" role="tablist" aria-label="Akış görünümleri">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'automations'}
            className={`ms-seg-btn${subTab === 'automations' ? ' is-active' : ''}`}
            onClick={() => {
              triggerHaptic('light');
              setSubTab('automations');
            }}
          >
            Otomasyonlar{automations.length > 0 ? ` (${automations.length})` : ''}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'code_workflows'}
            className={`ms-seg-btn${subTab === 'code_workflows' ? ' is-active' : ''}`}
            onClick={() => {
              triggerHaptic('light');
              setSubTab('code_workflows');
            }}
          >
            Kod Akışları
            {pendingAsks.length > 0 ? (
              <span className="aw-tab-alert">{pendingAsks.length}</span>
            ) : codeRuns.filter((r) => r.status === 'running').length > 0 ? (
              ` (${codeRuns.filter((r) => r.status === 'running').length})`
            ) : (
              ''
            )}
          </button>
        </div>

        <IconButton
          label="Yenile"
          className={isRefreshing ? 'sv-spin' : undefined}
          disabled={!connected || isRefreshing}
          onClick={handleRefresh}
        >
          <RefreshIcon size={18} />
        </IconButton>
      </div>

      {okNote ? (
        <div className="ms-ok-note" role="status">
          <span>{okNote}</span>
          <button
            type="button"
            className="sv-colab-notice-x"
            aria-label="Kapat"
            onClick={() => setOkNote(null)}
          >
            <XIcon size={14} />
          </button>
        </div>
      ) : null}

      {/* OTOMASYONLAR SEKMESİ */}
      {subTab === 'automations' ? (
        <div className="aw-stack">
          <ErrorNote message={autoError} />
          {loadingAuto && automations.length === 0 ? (
            <Loading label="Otomasyonlar yükleniyor…" />
          ) : null}

          {!loadingAuto && !autoError && automations.length === 0 ? (
            <EmptyState icon={<RepeatIcon size={30} />} title="Kayıtlı otomasyon yok">
              Mac&apos;te oluşturduğun zamanlı görevler ve webhook otomasyonları burada görünür; tek
              dokunuşla çalıştırıp göreve çevirebilirsin.
            </EmptyState>
          ) : null}

          {automations.map((item) => {
            const projectName = item.projectId ? projectNameById.get(item.projectId) : null;
            const runs = runsByAutomation[item.id] ?? [];
            const activeRun = runs.find((r) => isAutomationRunActive(r.status)) ?? null;

            return (
              <article key={item.id} className="aw-card">
                <div className="aw-card-head">
                  <div className="aw-card-titles">
                    <div className="aw-title-row">
                      <strong>{item.name}</strong>
                      <span className={`sv-colab-pill${item.enabled ? ' is-role-ai' : ''}`}>
                        {item.enabled ? 'Aktif' : 'Pasif'}
                      </span>
                    </div>
                    <span className="aw-card-sub">
                      {projectName ? `${projectName} · ` : ''}
                      <ClockIcon size={12} />{' '}
                      {formatScheduleSummary(item.triggerConfig?.expr, item.triggerConfig?.tz)}
                    </span>
                  </div>

                  {activeRun ? (
                    <Button
                      variant="danger"
                      size="sm"
                      leading={<SquareStopIcon size={12} />}
                      busy={busyKey === `auto-cancel:${activeRun.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => handleCancelAutomationRun(item, activeRun)}
                    >
                      Durdur
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      leading={<PlayIcon size={13} />}
                      busy={busyKey === `auto-start:${item.id}`}
                      disabled={!connected || !item.projectId || busyKey !== null}
                      onClick={() => handleStartAutomation(item)}
                    >
                      Şimdi Çalıştır
                    </Button>
                  )}
                </div>

                {runs.length > 0 ? (
                  <div className="aw-runs-list">
                    {runs.slice(0, 3).map((run) => {
                      const running = isAutomationRunActive(run.status);
                      const timeLabel = formatTsRelative(
                        run.finishedAt ?? run.startedAt ?? run.scheduledAt
                      );
                      return (
                        <div key={run.id} className="aw-run-row">
                          <div className="aw-run-main">
                            <span className={`aw-status-pill ${automationRunTone(run.status)}`}>
                              {automationRunStatusLabel(run.status)}
                            </span>
                            <span className="aw-run-meta">
                              {run.triggerKind === 'manual' ? 'Elle' : 'Zamanlı'}
                              {timeLabel ? ` · ${timeLabel}` : ''}
                            </span>
                          </div>

                          <div className="aw-run-actions">
                            {running ? (
                              <Button
                                variant="danger"
                                size="sm"
                                busy={busyKey === `auto-cancel:${run.id}`}
                                disabled={busyKey !== null}
                                onClick={() => handleCancelAutomationRun(item, run)}
                              >
                                Durdur
                              </Button>
                            ) : null}
                            {run.status === 'done' ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                leading={<ExternalLinkIcon size={13} />}
                                busy={busyKey === `auto-adopt:${run.id}`}
                                disabled={busyKey !== null}
                                onClick={() => handleAdoptAutomationRun(item, run)}
                              >
                                Göreve Çevir
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}

      {/* KOD İŞ AKIŞLARI SEKMESİ */}
      {subTab === 'code_workflows' ? (
        <div className="aw-stack">
          <ErrorNote message={codeError} />
          {loadingCode && !codeStatus && codeRuns.length === 0 ? (
            <Loading label="Kod iş akışları yükleniyor…" />
          ) : null}

          {/* Soru / Onay Bekleyen Adımlar — En Üstte */}
          {pendingAsks.length > 0 ? (
            <Section
              title={
                <>
                  <ShieldAlertIcon size={15} /> Yanıt Bekleyen Adımlar
                </>
              }
              count={pendingAsks.length}
              tone="warn"
            >
              <div className="aw-stack">
                {pendingAsks.map(({ run, entry }) => {
                  const q = entry.question!;
                  return (
                    <article key={`${run.id}:${entry.name}`} className="aw-ask-card">
                      <div className="aw-ask-head">
                        <span className="sv-colab-pill is-warn">{run.workflow}</span>
                        {run.title ? <span className="aw-ask-run-title">{run.title}</span> : null}
                      </div>
                      <strong className="aw-ask-question">{q.title}</strong>
                      <div className="aw-ask-choices">
                        {q.choices.map((choice, idx) => (
                          <Button
                            key={choice}
                            variant={idx === 0 ? 'primary' : 'secondary'}
                            size="sm"
                            busy={busyKey === `ask:${run.id}:${entry.name}:${choice}`}
                            disabled={!connected || busyKey !== null}
                            onClick={() => handleAnswerAsk(run.id, entry.name, choice)}
                          >
                            {choice}
                          </Button>
                        ))}
                      </div>
                    </article>
                  );
                })}
              </div>
            </Section>
          ) : null}

          {/* Aktif ve Son Çalışmalar */}
          {codeRuns.length > 0 ? (
            <Section title="Son Çalışmalar" count={codeRuns.length}>
              <div className="aw-stack">
                {codeRuns.map((run) => {
                  const isRunningOrWaiting = run.status === 'running' || run.status === 'waiting';
                  const isPaused = run.status === 'paused';
                  return (
                    <article key={run.id} className="aw-card">
                      <div className="aw-card-head">
                        <div className="aw-card-titles">
                          <div className="aw-title-row">
                            <strong>{run.title || run.workflow}</strong>
                            <span className={`aw-status-pill ${codeRunTone(run.status)}`}>
                              {codeRunStatusLabel(run.status)}
                            </span>
                          </div>
                          <span className="aw-card-sub">
                            {run.workflow} v{run.version} · {triggerKindLabel(run.trigger.kind)} ·{' '}
                            {formatTsRelative(run.updatedAt)}
                          </span>
                        </div>
                      </div>

                      {run.entries.length > 0 ? (
                        <div className="aw-step-pills">
                          {run.entries.map((entry) => (
                            <span
                              key={`${entry.name}-${entry.startedAt}`}
                              className={`aw-step-pill is-${entry.status}`}
                            >
                              {entry.name}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {run.error || run.reason ? (
                        <p className="aw-run-note">{run.error || run.reason}</p>
                      ) : null}

                      {isRunningOrWaiting || isPaused ? (
                        <div className="aw-card-actions">
                          {isRunningOrWaiting ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              leading={<PauseIcon size={13} />}
                              busy={busyKey === `cw-pause:${run.id}`}
                              disabled={!connected || busyKey !== null}
                              onClick={() => handleCodeRunControl(run.id, 'pause')}
                            >
                              Duraklat
                            </Button>
                          ) : null}
                          {isPaused ? (
                            <Button
                              variant="primary"
                              size="sm"
                              leading={<PlayIcon size={13} />}
                              busy={busyKey === `cw-resume:${run.id}`}
                              disabled={!connected || busyKey !== null}
                              onClick={() => handleCodeRunControl(run.id, 'resume')}
                            >
                              Devam Et
                            </Button>
                          ) : null}
                          <Button
                            variant="danger"
                            size="sm"
                            leading={<SquareStopIcon size={12} />}
                            busy={busyKey === `cw-cancel:${run.id}`}
                            disabled={!connected || busyKey !== null}
                            onClick={() => handleCodeRunControl(run.id, 'cancel')}
                          >
                            İptal Et
                          </Button>
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            </Section>
          ) : null}

          {/* Tanımlı Kod Akışları */}
          {latestDefinitions.length > 0 ? (
            <Section title="Tanımlı Kod Akışları" count={latestDefinitions.length}>
              <div className="aw-stack">
                {latestDefinitions.map((def) => (
                  <article key={`${def.name}@${def.version}`} className="aw-card">
                    <div className="aw-card-head">
                      <div className="aw-card-titles">
                        <div className="aw-title-row">
                          <strong>{def.name}</strong>
                          <span className="sv-colab-pill">v{def.version}</span>
                        </div>
                        <span className="aw-card-sub">
                          {def.description || `${def.triggers.length} tetikleyici`}
                        </span>
                      </div>

                      <Button
                        variant="primary"
                        size="sm"
                        leading={<ZapIcon size={14} />}
                        disabled={!connected || busyKey !== null}
                        onClick={() => {
                          triggerHaptic('light');
                          setStartDef(def);
                          setStartInput('');
                          setStartKey('');
                        }}
                      >
                        Başlat
                      </Button>
                    </div>

                    {def.triggers.length > 0 ? (
                      <div className="aw-step-pills">
                        {def.triggers.map((t, idx) => (
                          <span key={`${t.kind}-${idx}`} className="aw-step-pill">
                            {triggerKindLabel(t.kind)} · {t.label}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            </Section>
          ) : !loadingCode && !codeError && codeRuns.length === 0 ? (
            <EmptyState icon={<WorkflowIcon size={30} />} title="Tanımlı kod iş akışı yok">
              Mac&apos;teki kod tabanlı iş akışları burada listelenir; bekleyen onayları yanıtlayıp
              telefondan akış başlatabilirsin.
            </EmptyState>
          ) : null}
        </div>
      ) : null}

      {/* KOD AKIŞI BAŞLATMA ALT SAYFASI */}
      <Sheet
        open={startDef !== null}
        onClose={() => {
          if (!busyKey) setStartDef(null);
        }}
        title={startDef ? `${startDef.name} Başlat` : 'Kod Akışını Başlat'}
        subtitle={startDef?.description ?? (startDef ? `Sürüm v${startDef.version}` : undefined)}
        footer={
          <Button
            variant="primary"
            size="lg"
            block
            leading={<PlayIcon size={15} />}
            busy={startDef ? busyKey === `cw-start:${startDef.name}` : false}
            disabled={!connected || !startDef}
            onClick={handleStartCodeWorkflow}
          >
            Akışı Başlat
          </Button>
        }
      >
        <div className="aw-launch-form">
          <div>
            <label className="sv-label" htmlFor="aw-cw-input">
              Girdi (JSON veya düz metin — isteğe bağlı)
            </label>
            <textarea
              id="aw-cw-input"
              className="sv-field aw-json-input"
              rows={4}
              value={startInput}
              placeholder='Örn. {"hedef": "main"} veya düz açıklama…'
              onChange={(event) => setStartInput(event.target.value)}
            />
          </div>

          <div>
            <label className="sv-label" htmlFor="aw-cw-key">
              Çalışma Anahtarı (isteğe bağlı)
            </label>
            <input
              id="aw-cw-key"
              type="text"
              className="sv-field"
              value={startKey}
              placeholder="Tekil takip anahtarı"
              onChange={(event) => setStartKey(event.target.value)}
            />
          </div>
        </div>
      </Sheet>
    </div>
  );
}
