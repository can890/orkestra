import { useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_REMOTE_CATALOG,
  TEAM_EFFORT_LABELS,
  TEAM_EFFORT_LEVELS,
  TEAM_PIPELINE_STAGES,
  TEAM_PRESETS,
  TEAM_ROLE_DESCRIPTIONS,
  TEAM_ROLE_KEYS,
  TEAM_ROLE_LABELS,
  buildOrchestraSettings,
  buildTeamBlueprintFromPreset,
  estimateBlueprintSavingsPct,
  isWorkerActive,
  mapOrchestraBoard,
  mapOrchestraBoardMessage,
  roleLabel,
  saveAgentTeamPreferences,
  stageLabel,
  verifierStatusLabel,
  workerStatusLabel,
  type OrchestraBoardMessageView,
  type OrchestraSessionView,
  type OrchestraWorkerView,
  type RemoteCatalogAgent,
  type TeamBlueprint,
  type TeamEffortLevel,
  type TeamRoleKey,
} from '@/core/agent-team';
import { triggerHaptic } from '@/core/native-bridge';
import {
  MAC_UPDATE_REQUIRED_NOTE,
  describeCallError,
  isUnsupportedProcedureError,
  unwrapResult,
  type RemoteApi,
} from '@/core/wire-client';
import { ErrorNote, providerDisplayName } from './components';
import {
  AgentTeamIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  GitBranchIcon,
  MessageSquareIcon,
  RefreshIcon,
  SquareStopIcon,
} from './icons';
import { Button, Chip, EmptyState, Sheet } from './kit';
import { ProviderAvatar } from './ProviderBrand';

export type AgentTeamDraftState = {
  blueprint: TeamBlueprint;
  maxParallel: number;
  isolateWorktrees: boolean;
  autoApproveWorkers: boolean;
};

/**
 * Hem Yeni Sohbet hem Model ve Efor sayfalarında ortak kullanılan Ajan Takımı yapılandırıcısı.
 * 3 masaüstü ön ayarı, 4 rol (Şef / Çalışanlar / Doğrulayıcı / Kâtip), paralellik ve Git izole ayarları.
 */
export function AgentTeamConfigView(props: {
  value: AgentTeamDraftState;
  catalogAgents: readonly RemoteCatalogAgent[];
  agentNames: Record<string, string>;
  onChange: (next: AgentTeamDraftState) => void;
}) {
  const { value, onChange } = props;
  const catalog = useMemo<RemoteCatalogAgent[]>(() => {
    const usable = props.catalogAgents.filter((a) => a.installed && a.supportsAcp);
    if (usable.length > 0) return usable;
    if (props.catalogAgents.length > 0) return [...props.catalogAgents];
    return [...DEFAULT_REMOTE_CATALOG];
  }, [props.catalogAgents]);

  const savingsPct = useMemo(
    () => estimateBlueprintSavingsPct(value.blueprint),
    [value.blueprint]
  );

  function selectPreset(presetId: string): void {
    triggerHaptic('light');
    const bp = buildTeamBlueprintFromPreset(presetId, catalog);
    const next: AgentTeamDraftState = { ...value, blueprint: bp };
    onChange(next);
    saveAgentTeamPreferences({
      presetId: bp.presetId,
      blueprint: bp,
      maxParallel: next.maxParallel,
      isolateWorktrees: next.isolateWorktrees,
      autoApproveWorkers: next.autoApproveWorkers,
    });
  }

  function updateRole(
    role: TeamRoleKey,
    patch: Partial<{ providerId: string; modelId: string; effort: TeamEffortLevel }>
  ): void {
    const currentSlot = value.blueprint[role];
    let nextProvider = patch.providerId ?? currentSlot.providerId;
    let nextModel = patch.modelId ?? currentSlot.modelId;
    if (patch.providerId && patch.providerId !== currentSlot.providerId && !patch.modelId) {
      const targetAgent = catalog.find((a) => a.id === patch.providerId);
      nextModel = targetAgent?.models[0]?.id ?? '__default__';
      nextProvider = patch.providerId;
    }
    const nextBlueprint: TeamBlueprint = {
      ...value.blueprint,
      [role]: {
        providerId: nextProvider,
        modelId: nextModel,
        effort: patch.effort ?? currentSlot.effort,
      },
    };
    const next: AgentTeamDraftState = { ...value, blueprint: nextBlueprint };
    onChange(next);
    saveAgentTeamPreferences({
      presetId: nextBlueprint.presetId,
      blueprint: nextBlueprint,
      maxParallel: next.maxParallel,
      isolateWorktrees: next.isolateWorktrees,
      autoApproveWorkers: next.autoApproveWorkers,
    });
  }

  function updateOption(
    patch: Partial<Pick<AgentTeamDraftState, 'maxParallel' | 'isolateWorktrees' | 'autoApproveWorkers'>>
  ): void {
    triggerHaptic('light');
    const next: AgentTeamDraftState = { ...value, ...patch };
    onChange(next);
    saveAgentTeamPreferences({
      presetId: next.blueprint.presetId,
      blueprint: next.blueprint,
      maxParallel: next.maxParallel,
      isolateWorktrees: next.isolateWorktrees,
      autoApproveWorkers: next.autoApproveWorkers,
    });
  }

  return (
    <div className="team-config">
      <div className="team-presets" role="radiogroup" aria-label="Ajan Takımı ön ayarları">
        {TEAM_PRESETS.map((preset) => {
          const selected = value.blueprint.presetId === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={`team-preset-card${selected ? ' is-selected' : ''}`}
              onClick={() => selectPreset(preset.id)}
            >
              <div className="team-preset-head">
                <strong className="team-preset-name">{preset.name}</strong>
                <span className="team-preset-badge">{preset.badge}</span>
              </div>
              <p className="team-preset-tagline">{preset.tagline}</p>
            </button>
          );
        })}
      </div>

      <div className="team-savings-row">
        <span className="sv-label">Takım rolleri</span>
        <span className="team-savings-pill">Tahmini ~%{savingsPct} kota tasarrufu</span>
      </div>

      <div className="team-roles">
        {TEAM_ROLE_KEYS.map((roleKey) => {
          const slot = value.blueprint[roleKey];
          const activeAgent =
            catalog.find((a) => a.id === slot.providerId) ??
            DEFAULT_REMOTE_CATALOG.find((a) => a.id === slot.providerId);
          const models = activeAgent?.models ?? [];
          const hasSelectedModel = models.some((m) => m.id === slot.modelId);
          return (
            <div key={roleKey} className="team-role-card">
              <div className="team-role-head">
                <div className="team-role-title">
                  <ProviderAvatar
                    providerId={slot.providerId}
                    size="sm"
                    names={props.agentNames}
                  />
                  <div>
                    <strong>{TEAM_ROLE_LABELS[roleKey]}</strong>
                    <span className="team-role-desc">{TEAM_ROLE_DESCRIPTIONS[roleKey]}</span>
                  </div>
                </div>
              </div>

              <div className="team-role-controls">
                <label className="team-select-wrap">
                  <span className="team-select-label">Sağlayıcı</span>
                  <select
                    className="sv-field team-select"
                    value={slot.providerId}
                    onChange={(event) => updateRole(roleKey, { providerId: event.target.value })}
                  >
                    {catalog.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {providerDisplayName(agent.id, props.agentNames)}
                      </option>
                    ))}
                    {!catalog.some((a) => a.id === slot.providerId) ? (
                      <option value={slot.providerId}>
                        {providerDisplayName(slot.providerId, props.agentNames)}
                      </option>
                    ) : null}
                  </select>
                </label>

                <label className="team-select-wrap">
                  <span className="team-select-label">Model</span>
                  <select
                    className="sv-field team-select"
                    value={slot.modelId}
                    onChange={(event) => updateRole(roleKey, { modelId: event.target.value })}
                  >
                    {!hasSelectedModel && slot.modelId ? (
                      <option value={slot.modelId}>{slot.modelId}</option>
                    ) : null}
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="sv-chip-bar team-effort-bar" role="radiogroup" aria-label="Efor">
                {TEAM_EFFORT_LEVELS.map((effort) => (
                  <Chip
                    key={effort}
                    selected={slot.effort === effort}
                    onClick={() => updateRole(roleKey, { effort })}
                  >
                    {TEAM_EFFORT_LABELS[effort]}
                  </Chip>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      <div className="team-options-box">
        <div className="team-opt-row">
          <span className="sv-label">Paralel işçi sayısı</span>
          <div className="sv-chip-bar" role="radiogroup" aria-label="Paralel işçi">
            {[1, 2, 3, 4].map((count) => (
              <Chip
                key={count}
                selected={value.maxParallel === count}
                onClick={() => updateOption({ maxParallel: count })}
              >
                {count} işçi
              </Chip>
            ))}
          </div>
        </div>

        <button
          type="button"
          className={`team-toggle-row${value.isolateWorktrees ? ' is-on' : ''}`}
          role="switch"
          aria-checked={value.isolateWorktrees}
          onClick={() => updateOption({ isolateWorktrees: !value.isolateWorktrees })}
        >
          <span>
            <strong>İzole Git worktree</strong>
            <small>Her işçi ayrı dalda çalışır, dosya çakışması olmaz</small>
          </span>
          <span className="team-toggle-pill">{value.isolateWorktrees ? 'Açık' : 'Kapalı'}</span>
        </button>

        <button
          type="button"
          className={`team-toggle-row${value.autoApproveWorkers ? ' is-on' : ''}`}
          role="switch"
          aria-checked={value.autoApproveWorkers}
          onClick={() => updateOption({ autoApproveWorkers: !value.autoApproveWorkers })}
        >
          <span>
            <strong>İşçileri otomatik onayla</strong>
            <small>İzole işçiler duraksamadan akışı sürdürür</small>
          </span>
          <span className="team-toggle-pill">{value.autoApproveWorkers ? 'Açık' : 'Kapalı'}</span>
        </button>
      </div>
    </div>
  );
}

type TeamSheetTab = 'workers' | 'board' | 'settings';

function formatBoardTime(epochMs: number): string {
  if (!epochMs) return '';
  try {
    return new Date(epochMs).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function boardKindLabel(kind: OrchestraBoardMessageView['kind']): string {
  switch (kind) {
    case 'brief':
      return 'Görev';
    case 'question':
      return 'Soru';
    case 'result':
      return 'Sonuç';
    default:
      return 'Güncelleme';
  }
}

/**
 * Canlı Ajan Takımı görev izleme, ortak mesaj panosu, işçi durdurma / dal birleştirme
 * ve yerinde takım güncelleme alt sayfası.
 */
export function AgentTeamSheet(props: {
  open: boolean;
  api: RemoteApi;
  conversationId: string;
  projectId?: string;
  taskId?: string;
  session: OrchestraSessionView;
  catalogAgents: readonly RemoteCatalogAgent[];
  agentNames: Record<string, string>;
  onSessionUpdated: () => void;
  onClose: () => void;
}) {
  const { session } = props;
  const [tab, setTab] = useState<TeamSheetTab>('workers');
  const [boardMessages, setBoardMessages] = useState<OrchestraBoardMessageView[]>(session.board);
  const [boardDraft, setBoardDraft] = useState('');
  const [boardSending, setBoardSending] = useState(false);
  const [expandedWorkers, setExpandedWorkers] = useState<Record<string, boolean>>({});
  const [busyWorkerId, setBusyWorkerId] = useState<string | null>(null);
  const [mergingAll, setMergingAll] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [draftConfig, setDraftConfig] = useState<AgentTeamDraftState>(() => ({
    blueprint:
      session.blueprint ?? buildTeamBlueprintFromPreset('gemini-4-trinity', props.catalogAgents),
    maxParallel: session.maxParallel,
    isolateWorktrees: session.isolateWorktrees,
    autoApproveWorkers: session.autoApproveWorkers,
  }));

  useEffect(() => {
    setBoardMessages(session.board);
  }, [session.board]);

  useEffect(() => {
    if (!props.open || tab !== 'board') return;
    let active = true;
    void props.api
      .call('conversations.orchestra.board', { conversationId: props.conversationId })
      .then((raw) => {
        if (!active) return;
        setBoardMessages(mapOrchestraBoard(unwrapResult(raw)));
      })
      .catch(() => {
        // Pano yenileme başarısız olursa oturumdan gelen mesajları koru.
      });
    return () => {
      active = false;
    };
  }, [props.open, tab, props.api, props.conversationId]);

  const activeStage = session.teamState?.stage ?? 'planning';
  const stageIdx = TEAM_PIPELINE_STAGES.indexOf(activeStage);
  const pendingBranches = session.workers.filter(
    (w) => w.branchName && w.mergeStatus === 'pending'
  );

  async function cancelWorker(worker: OrchestraWorkerView): Promise<void> {
    if (busyWorkerId) return;
    triggerHaptic('warning');
    setBusyWorkerId(worker.workerId);
    setStatusMsg(null);
    try {
      unwrapResult(
        await props.api.call('conversations.orchestra.cancelWorker', {
          conversationId: props.conversationId,
          workerId: worker.workerId,
        })
      );
      setStatusMsg({ tone: 'ok', text: `${worker.title} durduruldu.` });
      props.onSessionUpdated();
    } catch (error) {
      setStatusMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(error)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(error),
      });
    } finally {
      setBusyWorkerId(null);
    }
  }

  async function mergeSingleWorker(worker: OrchestraWorkerView): Promise<void> {
    if (busyWorkerId) return;
    triggerHaptic('medium');
    setBusyWorkerId(worker.workerId);
    setStatusMsg(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.orchestra.mergeWorker', {
          conversationId: props.conversationId,
          workerId: worker.workerId,
          cleanup: true,
        })
      ) as { ok?: boolean; message?: string } | null;
      setStatusMsg({
        tone: raw?.ok === false ? 'err' : 'ok',
        text: raw?.message || `${worker.title} dalı birleştirildi.`,
      });
      props.onSessionUpdated();
    } catch (error) {
      setStatusMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(error)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(error),
      });
    } finally {
      setBusyWorkerId(null);
    }
  }

  async function mergeAllWorkers(): Promise<void> {
    if (mergingAll) return;
    triggerHaptic('medium');
    setMergingAll(true);
    setStatusMsg(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.orchestra.mergeAllWorkers', {
          conversationId: props.conversationId,
          cleanup: true,
        })
      ) as { ok?: boolean; message?: string } | null;
      setStatusMsg({
        tone: raw?.ok === false ? 'err' : 'ok',
        text: raw?.message || 'Tüm işçi dalları birleştirildi.',
      });
      props.onSessionUpdated();
    } catch (error) {
      setStatusMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(error)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(error),
      });
    } finally {
      setMergingAll(false);
    }
  }

  async function postBoardMessage(): Promise<void> {
    const text = boardDraft.trim();
    if (!text || boardSending) return;
    triggerHaptic('light');
    setBoardSending(true);
    setStatusMsg(null);
    try {
      const raw = unwrapResult(
        await props.api.call('conversations.orchestra.postBoard', {
          conversationId: props.conversationId,
          author: 'Kullanıcı',
          to: 'all',
          kind: 'update',
          text,
        })
      );
      const posted = mapOrchestraBoardMessage(raw);
      if (posted) {
        setBoardMessages((prev) => [...prev, posted]);
      }
      setBoardDraft('');
      props.onSessionUpdated();
    } catch (error) {
      setStatusMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(error)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(error),
      });
    } finally {
      setBoardSending(false);
    }
  }

  async function saveUpdatedTeam(): Promise<void> {
    if (savingSettings || !props.projectId || !props.taskId) return;
    triggerHaptic('medium');
    setSavingSettings(true);
    setStatusMsg(null);
    try {
      const settings = buildOrchestraSettings(draftConfig.blueprint, props.catalogAgents, {
        maxParallel: draftConfig.maxParallel,
        isolateWorktrees: draftConfig.isolateWorktrees,
        autoApproveWorkers: draftConfig.autoApproveWorkers,
      });
      unwrapResult(
        await props.api.call('conversations.orchestra.register', {
          conversationId: props.conversationId,
          projectId: props.projectId,
          taskId: props.taskId,
          settings,
        })
      );
      setStatusMsg({ tone: 'ok', text: 'Ajan Takımı ayarları güncellendi.' });
      props.onSessionUpdated();
    } catch (error) {
      setStatusMsg({
        tone: 'err',
        text: isUnsupportedProcedureError(error)
          ? MAC_UPDATE_REQUIRED_NOTE
          : describeCallError(error),
      });
    } finally {
      setSavingSettings(false);
    }
  }

  const savingsPct =
    session.teamState?.estimatedSavingsPct ??
    (session.blueprint ? estimateBlueprintSavingsPct(session.blueprint) : 45);

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      size="full"
      title={session.blueprint?.presetName || 'Ajan Takımı'}
      subtitle={`${stageLabel(activeStage)} · ${session.workers.length} işçi · -%${savingsPct} kota`}
      headerAction={
        <button
          type="button"
          className="sv-icon-btn"
          aria-label="Yenile"
          onClick={() => props.onSessionUpdated()}
        >
          <RefreshIcon size={18} />
        </button>
      }
      footer={
        tab === 'workers' && pendingBranches.length > 0 ? (
          <Button
            variant="primary"
            size="lg"
            block
            busy={mergingAll}
            leading={<GitBranchIcon size={18} />}
            onClick={() => void mergeAllWorkers()}
          >
            Tüm Dalları Birleştir ({pendingBranches.length})
          </Button>
        ) : tab === 'settings' && props.projectId && props.taskId ? (
          <Button
            variant="primary"
            size="lg"
            block
            busy={savingSettings}
            leading={<CheckIcon size={18} />}
            onClick={() => void saveUpdatedTeam()}
          >
            Takım Ayarlarını Kaydet
          </Button>
        ) : undefined
      }
    >
      <div className="team-stages" role="list" aria-label="Görev aşamaları">
        {TEAM_PIPELINE_STAGES.map((stage, idx) => {
          const isDone = idx < stageIdx || activeStage === 'ready';
          const isActive = idx === stageIdx && activeStage !== 'ready';
          return (
            <span
              key={stage}
              role="listitem"
              className={`team-stage${isActive ? ' is-active' : ''}${isDone ? ' is-done' : ''}`}
            >
              {stageLabel(stage)}
            </span>
          );
        })}
      </div>

      {session.teamState ? (
        <div className="team-meta-pills">
          <span className="team-meta-pill">
            Doğrulayıcı: {verifierStatusLabel(session.teamState.verifierStatus)}
          </span>
          <span className="team-meta-pill">-%{savingsPct} tahmini kota</span>
          {session.teamState.proofSummary ? (
            <span className="team-meta-pill">{session.teamState.proofSummary}</span>
          ) : null}
        </div>
      ) : null}

      <div className="pano-seg team-seg" role="tablist" aria-label="Takım sekmeleri">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'workers'}
          className={tab === 'workers' ? 'is-active' : ''}
          onClick={() => setTab('workers')}
        >
          İşçiler ({session.workers.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'board'}
          className={tab === 'board' ? 'is-active' : ''}
          onClick={() => setTab('board')}
        >
          Ortak Pano ({boardMessages.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'settings'}
          className={tab === 'settings' ? 'is-active' : ''}
          onClick={() => setTab('settings')}
        >
          Takım Ayarları
        </button>
      </div>

      {statusMsg ? (
        statusMsg.tone === 'err' ? (
          <ErrorNote message={statusMsg.text} />
        ) : (
          <div className="team-ok-note" role="status">
            {statusMsg.text}
          </div>
        )
      ) : null}

      {tab === 'workers' ? (
        session.workers.length === 0 ? (
          <EmptyState icon={<AgentTeamIcon size={30} />} title="Henüz çalışan işçi yok">
            Şef görevi parçaladığında paralel işçiler, doğrulayıcı ve kâtip burada canlı görünür.
          </EmptyState>
        ) : (
          <div className="team-workers-list">
            {session.workers.map((worker) => {
              const active = isWorkerActive(worker.status);
              const expanded = Boolean(expandedWorkers[worker.workerId]);
              const busy = busyWorkerId === worker.workerId;
              return (
                <article key={worker.workerId} className="team-worker-card">
                  <div className="team-worker-head">
                    <ProviderAvatar
                      providerId={worker.providerId}
                      size="sm"
                      names={props.agentNames}
                    />
                    <div className="team-worker-titles">
                      <strong>{worker.title}</strong>
                      <span>
                        {roleLabel(worker.teamRole)} ·{' '}
                        {worker.modelName ||
                          worker.model ||
                          providerDisplayName(worker.providerId, props.agentNames)}
                      </span>
                    </div>
                    <span className={`team-worker-status is-${worker.status}`}>
                      {workerStatusLabel(worker.status)}
                    </span>
                  </div>

                  {worker.ownedPaths.length > 0 ? (
                    <div className="team-worker-paths">
                      {worker.ownedPaths.slice(0, 4).map((p) => (
                        <span key={p} className="team-path-pill">
                          {p}
                        </span>
                      ))}
                      {worker.ownedPaths.length > 4 ? (
                        <span className="team-path-pill">+{worker.ownedPaths.length - 4}</span>
                      ) : null}
                    </div>
                  ) : null}

                  {worker.errorMessage ? (
                    <p className="team-worker-err">{worker.errorMessage}</p>
                  ) : null}

                  {worker.report ? (
                    <div className="team-worker-report-wrap">
                      <button
                        type="button"
                        className="team-report-toggle"
                        onClick={() =>
                          setExpandedWorkers((prev) => ({
                            ...prev,
                            [worker.workerId]: !prev[worker.workerId],
                          }))
                        }
                      >
                        <span>{expanded ? 'Raporu gizle' : 'Raporu göster'}</span>
                        {expanded ? <ChevronUpIcon size={15} /> : <ChevronDownIcon size={15} />}
                      </button>
                      {expanded ? <pre className="team-worker-report">{worker.report}</pre> : null}
                    </div>
                  ) : null}

                  <div className="team-worker-actions">
                    {active ? (
                      <Button
                        variant="danger"
                        size="sm"
                        busy={busy}
                        leading={<SquareStopIcon size={13} />}
                        onClick={() => void cancelWorker(worker)}
                      >
                        Durdur
                      </Button>
                    ) : null}
                    {worker.branchName && worker.mergeStatus === 'pending' ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        busy={busy}
                        leading={<GitBranchIcon size={14} />}
                        onClick={() => void mergeSingleWorker(worker)}
                      >
                        Dalı Birleştir
                      </Button>
                    ) : null}
                    {worker.mergeStatus === 'merged' ? (
                      <span className="team-merged-tag">Birleştirildi</span>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )
      ) : null}

      {tab === 'board' ? (
        <div className="team-board-wrap">
          <div className="team-board-list">
            {boardMessages.length === 0 ? (
              <EmptyState icon={<MessageSquareIcon size={28} />} title="Ortak pano henüz boş">
                Aşağıdan tüm takıma veya şefe doğrudan yönlendirme notu bırakabilirsin.
              </EmptyState>
            ) : (
              boardMessages.map((msg) => (
                <div key={msg.id} className="team-board-msg">
                  <div className="team-board-msg-head">
                    <strong>{msg.author}</strong>
                    {msg.to ? <span className="team-board-to">→ {msg.to}</span> : null}
                    <span className="team-board-kind">{boardKindLabel(msg.kind)}</span>
                    <span className="team-board-time">{formatBoardTime(msg.createdAt)}</span>
                  </div>
                  <p className="team-board-text">{msg.text}</p>
                </div>
              ))
            )}
          </div>
          <form
            className="team-board-form"
            onSubmit={(event) => {
              event.preventDefault();
              void postBoardMessage();
            }}
          >
            <input
              type="text"
              className="sv-field"
              value={boardDraft}
              placeholder="Takım panosuna talimat yaz…"
              onChange={(event) => setBoardDraft(event.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              busy={boardSending}
              disabled={!boardDraft.trim()}
              leading={<ArrowUpIcon size={16} />}
            >
              Gönder
            </Button>
          </form>
        </div>
      ) : null}

      {tab === 'settings' ? (
        <AgentTeamConfigView
          value={draftConfig}
          catalogAgents={props.catalogAgents}
          agentNames={props.agentNames}
          onChange={setDraftConfig}
        />
      ) : null}
    </Sheet>
  );
}
