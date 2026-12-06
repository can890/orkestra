import { Button, Input, toast } from '@orkestra/ui/react/primitives';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Crown,
  GitBranch,
  GitMerge,
  Layers,
  Lock,
  MessageSquare,
  Send,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import type {
  OrchestraBoardMessage,
  OrchestraSession,
} from '@core/features/orchestra/api/orchestra';
import {
  analyzeBlueprintEconomics,
  type OrchestraTeamStage,
} from '@core/features/orchestra/api/orchestra-team-blueprint';
import { AgentTeamIcon } from '@core/features/orchestra/contributions/browser/agent-team-picker-panel';

const STAGE_ORDER: readonly OrchestraTeamStage[] = [
  'planning',
  'swarm',
  'verifying',
  'scribe',
  'ready',
];

function shortSlotLabel(modelId: string, providerId: string): string {
  if (!modelId || modelId === '__default__') return providerId;
  return modelId
    .replace(/^gemini-4-/i, 'G4 ')
    .replace(/^claude-/i, 'Claude ')
    .replace(/^gpt-/i, 'GPT-')
    .replace(/-high$/i, ' High')
    .replace(/-medium$/i, ' Med')
    .replace(/-low$/i, ' Low');
}

/**
 * Orkestra (çok ajanlı) oturumlarında izole işçi dallarını tek tıkla birleştirmeyi ve
 * ortak koordinasyon mesaj panosunu canlı izlemeyi sağlayan kompakt şerit.
 * Ajan Takımı (Blueprint) oturumlarında 4 aşamalı görsel görev kontrol paneline dönüşür.
 */
export function OrchestraSwarmPanel({
  conversationId,
  refreshKey = 0,
}: {
  conversationId: string;
  refreshKey?: number;
}) {
  const [session, setSession] = useState<OrchestraSession | null>(null);
  const [board, setBoard] = useState<OrchestraBoardMessage[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);
  const [mergingId, setMergingId] = useState<string | null>(null);
  const [mergingAll, setMergingAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const client = await getConversationsClient();
      const info = await client.orchestra.get({ conversationId });
      setSession(info);
      if (info) {
        const messages = await client.orchestra.board({ conversationId });
        setBoard(messages);
      } else {
        setBoard([]);
      }
    } catch {
      // Orkestra oturumu değilse sessizce gizle.
    }
  }, [conversationId]);

  useEffect(() => {
    setSession(null);
    setBoard([]);
    setExpanded(false);
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    if (!session) return;
    const id = window.setInterval(() => {
      void refresh();
    }, 5_000);
    return () => window.clearInterval(id);
  }, [session, refresh]);

  if (!session) return null;

  const isolatedWorkers = session.workers.filter((w) => Boolean(w.branchName));
  const pendingMergeCount = isolatedWorkers.filter(
    (w) => w.mergeStatus !== 'merged' && w.mergeStatus !== 'cleaned'
  ).length;
  const blockedWorkers = session.workers.filter((w) => Boolean(w.offLimitsBlocked?.length));

  const handleMergeWorker = async (workerId: string, title: string, allowOffLimits = false) => {
    setMergingId(workerId);
    try {
      const client = await getConversationsClient();
      const res = await client.orchestra.mergeWorker({
        conversationId,
        workerId,
        cleanup: true,
        ...(allowOffLimits ? { allowOffLimits: true } : {}),
      });
      if (res.ok && res.merged) {
        toast.success(`${title}: ${res.message}`);
      } else {
        toast.warning(`${title}: ${res.message}`);
      }
      await refresh();
    } catch (error) {
      toast.error('İşçi dalı birleştirilemedi', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setMergingId(null);
    }
  };

  const handleMergeAll = async () => {
    if (mergingAll || pendingMergeCount === 0) return;
    setMergingAll(true);
    try {
      const client = await getConversationsClient();
      const res = await client.orchestra.mergeAllWorkers({
        conversationId,
        cleanup: true,
      });
      if (res.ok && res.failedCount === 0) {
        toast.success(res.message);
      } else {
        toast.warning(res.message);
      }
      await refresh();
    } catch (error) {
      toast.error('Dallar birleştirilemedi', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setMergingAll(false);
    }
  };

  const handlePostBoard = async () => {
    const text = draft.trim();
    if (!text || posting) return;
    setPosting(true);
    try {
      const client = await getConversationsClient();
      await client.orchestra.postBoard({
        conversationId,
        author: 'Kullanıcı',
        kind: 'update',
        text,
      });
      setDraft('');
      await refresh();
    } catch {
      toast.error('Panoya mesaj eklenemedi');
    } finally {
      setPosting(false);
    }
  };

  const blueprint = session.settings.teamBlueprint?.enabled
    ? session.settings.teamBlueprint
    : null;

  // ── Ajan Takımı (Blueprint) Görsel Görev Kontrol Paneli ──────────────────────
  if (blueprint) {
    const economics = analyzeBlueprintEconomics(blueprint);
    const state = session.teamState;
    const currentStage: OrchestraTeamStage = state?.stage ?? 'planning';
    const currentStageIndex = STAGE_ORDER.indexOf(currentStage);
    const workerLanes = session.workers.filter(
      (w) => !w.teamRole || w.teamRole === 'worker'
    );
    const verifierWorkers = session.workers.filter((w) => w.teamRole === 'verifier');
    const violations = state?.offLimitsViolations ?? 0;

    const stages: ReadonlyArray<{
      id: OrchestraTeamStage;
      num: string;
      label: string;
      color: 'blue' | 'emerald' | 'rose' | 'amber';
      detail?: string;
    }> = [
      {
        id: 'planning',
        num: '01',
        label: 'Şef',
        color: 'blue',
        detail: shortSlotLabel(blueprint.lead.modelId, blueprint.lead.providerId),
      },
      {
        id: 'swarm',
        num: '02',
        label: 'İşçiler',
        color: 'emerald',
        detail:
          workerLanes.length > 0
            ? `${workerLanes.length} şerit`
            : shortSlotLabel(blueprint.worker.modelId, blueprint.worker.providerId),
      },
      {
        id: 'verifying',
        num: '03',
        label: 'Müfettiş',
        color: 'rose',
        detail:
          state?.verifierStatus === 'accepted'
            ? 'Onay ✓'
            : state?.verifierStatus === 'rejected'
              ? `Düzeltme ${state.verifierFixRound}/${blueprint.maxFixRounds}`
              : state?.verifierStatus === 'running'
                ? 'İnceliyor…'
                : 'Salt-okunur',
      },
      {
        id: 'scribe',
        num: '04',
        label: blueprint.enableScribeLoop ? 'Yazman' : 'Onay',
        color: 'amber',
        detail:
          state?.stage === 'ready'
            ? 'Hazır ✓'
            : state?.scribeStatus === 'running'
              ? 'Not alıyor…'
              : blueprint.enableScribeLoop
                ? 'Hafıza'
                : 'Son söz',
      },
    ];

    return (
      <div
        className="mx-3 mb-1.5 overflow-hidden rounded-lg border border-white/[0.1] bg-gradient-to-r from-blue-500/[0.07] via-emerald-500/[0.05] to-rose-500/[0.06] text-xs shadow-xs"
        data-agent-team-banner="true"
      >
        <div
          className="h-[2px] w-full"
          style={{
            background:
              'linear-gradient(90deg, #3b82f6 0%, #3b82f6 33%, #10b981 33%, #10b981 66%, #ef4444 66%, #ef4444 100%)',
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-2 text-left text-foreground"
          >
            <span className="inline-flex items-center gap-1.5 font-semibold tracking-tight">
              <AgentTeamIcon size={14} />
              <span>Ajan Takımı</span>
            </span>
            <span className="hidden rounded bg-foreground/[0.07] px-1.5 py-0.5 text-[10px] font-medium text-foreground-muted sm:inline-block">
              {blueprint.presetName}
            </span>

            {/* 4 Aşamalı Canlı Pipeline Hapları */}
            <div className="flex flex-wrap items-center gap-1">
              {stages.map((step) => {
                const idx = STAGE_ORDER.indexOf(step.id);
                const isDone = currentStage === 'ready' || idx < currentStageIndex;
                const isActive = currentStage === step.id;
                const pillTone =
                  step.color === 'blue'
                    ? isActive
                      ? 'border-blue-400/50 bg-blue-500/20 text-blue-200'
                      : isDone
                        ? 'border-blue-500/30 bg-blue-500/10 text-blue-300/90'
                        : 'border-white/[0.07] bg-background/40 text-foreground-muted'
                    : step.color === 'emerald'
                      ? isActive
                        ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200'
                        : isDone
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300/90'
                          : 'border-white/[0.07] bg-background/40 text-foreground-muted'
                      : step.color === 'rose'
                        ? isActive
                          ? 'border-rose-400/50 bg-rose-500/20 text-rose-200'
                          : isDone
                            ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                            : 'border-white/[0.07] bg-background/40 text-foreground-muted'
                        : isActive
                          ? 'border-amber-400/50 bg-amber-500/20 text-amber-200'
                          : isDone
                            ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                            : 'border-white/[0.07] bg-background/40 text-foreground-muted';
                return (
                  <span
                    key={step.id}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${pillTone}`}
                  >
                    <span className="font-mono text-[9px] opacity-75">{step.num}</span>
                    <span>{step.label}</span>
                    {step.detail ? (
                      <span className="hidden opacity-80 md:inline">· {step.detail}</span>
                    ) : null}
                  </span>
                );
              })}
            </div>
          </button>

          <div className="flex shrink-0 items-center gap-1.5">
            {blueprint.offLimitsWall && (
              <span
                title="Koruma duvarı (.env, secrets/, migrations/, canlı dağıtım)"
                className={
                  violations > 0
                    ? 'inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300'
                    : 'hidden items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 lg:inline-flex'
                }
              >
                {violations > 0 ? (
                  <ShieldAlert className="size-2.5" />
                ) : (
                  <Lock className="size-2.5" />
                )}
                {violations > 0 ? `${violations} duvar uyarısı` : 'Duvar aktif'}
              </span>
            )}
            <span className="hidden items-center gap-0.5 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 sm:inline-flex">
              <Zap className="size-2.5" />
              -%{state?.estimatedSavingsPct ?? economics.estimatedSavingsPct}
            </span>
            {pendingMergeCount > 0 && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={mergingAll || mergingId !== null}
                onClick={() => void handleMergeAll()}
                className="border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
              >
                <GitMerge className="size-3" aria-hidden="true" />
                {mergingAll ? 'Birleştiriliyor…' : `Onayla ve birleştir (${pendingMergeCount})`}
              </Button>
            )}
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-label={expanded ? 'Ajan Takımı panelini daralt' : 'Ajan Takımı panelini aç'}
              className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
            >
              {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
            </button>
          </div>
        </div>

        {expanded && (
          <div className="flex flex-col gap-2.5 border-t border-white/[0.08] bg-background/45 px-2.5 py-2">
            {/* 4 Rol Özet Şeridi */}
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              <div className="rounded-md border border-blue-500/25 bg-blue-500/[0.06] px-2 py-1.5">
                <div className="flex items-center gap-1 text-[10px] font-semibold text-blue-300">
                  <Crown className="size-3" />
                  <span>01 Şef</span>
                </div>
                <div className="mt-0.5 truncate text-[10.5px] font-medium text-foreground">
                  {shortSlotLabel(blueprint.lead.modelId, blueprint.lead.providerId)}
                </div>
                <div className="text-[9.5px] text-foreground-muted">
                  {blueprint.leadNoCodeEdit ? 'Kod yazmaz · High' : 'High'}
                </div>
              </div>

              <div className="rounded-md border border-emerald-500/25 bg-emerald-500/[0.06] px-2 py-1.5">
                <div className="flex items-center gap-1 text-[10px] font-semibold text-emerald-300">
                  <Layers className="size-3" />
                  <span>02 İşçiler ({workerLanes.length})</span>
                </div>
                <div className="mt-0.5 truncate text-[10.5px] font-medium text-foreground">
                  {shortSlotLabel(blueprint.worker.modelId, blueprint.worker.providerId)}
                </div>
                <div className="text-[9.5px] text-foreground-muted">
                  {session.settings.isolateWorktrees ? 'İzole dal · 0 çakışma' : 'Klasör sahipliği'}
                </div>
              </div>

              <div className="rounded-md border border-rose-500/25 bg-rose-500/[0.06] px-2 py-1.5">
                <div className="flex items-center gap-1 text-[10px] font-semibold text-rose-300">
                  <ShieldCheck className="size-3" />
                  <span>03 Müfettiş ({verifierWorkers.length})</span>
                </div>
                <div className="mt-0.5 truncate text-[10.5px] font-medium text-foreground">
                  {shortSlotLabel(blueprint.verifier.modelId, blueprint.verifier.providerId)}
                </div>
                <div className="truncate text-[9.5px] text-foreground-muted">
                  {state?.proofSummary ??
                    `Salt-okunur · Max ${blueprint.maxFixRounds} tur`}
                </div>
              </div>

              <div className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2 py-1.5">
                <div className="flex items-center gap-1 text-[10px] font-semibold text-amber-300">
                  <BookOpen className="size-3" />
                  <span>04 Yazman</span>
                </div>
                <div className="mt-0.5 truncate text-[10.5px] font-medium text-foreground">
                  {shortSlotLabel(blueprint.scribe.modelId, blueprint.scribe.providerId)}
                </div>
                <div className="text-[9.5px] text-foreground-muted">
                  {state?.scribeStatus === 'done'
                    ? 'Dersler kaydedildi ✓'
                    : blueprint.enableScribeLoop
                      ? 'lessons.md + HANDOFF'
                      : 'Kapalı'}
                </div>
              </div>
            </div>

            {/* Koruma Duvarı Uyarısı varsa göster */}
            {blockedWorkers.length > 0 && (
              <div className="flex flex-col gap-1 rounded-md border border-rose-500/35 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-200">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="size-3.5 text-rose-400" />
                  <span>Koruma duvarı bazı dosyaları durdurdu (açık onayın gerekiyor)</span>
                </div>
                {blockedWorkers.map((worker) => (
                  <div
                    key={worker.workerId}
                    className="flex items-center justify-between gap-2 text-[10.5px]"
                  >
                    <span className="truncate">
                      {worker.title}: {worker.offLimitsBlocked?.join(', ')}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={mergingId === worker.workerId}
                      onClick={() => void handleMergeWorker(worker.workerId, worker.title, true)}
                    >
                      Onaylıyorum, birleştir
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {/* Aktif İşçi Şeritleri ve Dosya Sahipliği */}
            {session.workers.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px] font-medium text-foreground-muted">
                  Takım şeritleri ve dosya sahipliği
                </div>
                {session.workers.map((worker) => {
                  const isMerged =
                    worker.mergeStatus === 'merged' || worker.mergeStatus === 'cleaned';
                  const isConflict = worker.mergeStatus === 'conflict';
                  const roleTag =
                    worker.teamRole === 'verifier'
                      ? 'Müfettiş · Salt-okunur'
                      : worker.teamRole === 'scribe'
                        ? 'Yazman'
                        : 'İşçi';
                  return (
                    <div
                      key={worker.workerId}
                      className="flex items-center justify-between gap-2 rounded bg-background/60 px-2 py-1 text-[11px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-foreground/[0.08] px-1 py-0.5 text-[9.5px] font-medium text-foreground-muted">
                            {roleTag}
                          </span>
                          <span className="truncate font-medium text-foreground">
                            {worker.title}
                          </span>
                          {worker.modelName && (
                            <span className="hidden truncate text-[10px] text-foreground-muted sm:inline">
                              · {worker.modelName}
                            </span>
                          )}
                        </div>
                        {(worker.ownedPaths?.length || worker.branchName) && (
                          <div className="mt-0.5 truncate font-mono text-[10px] text-foreground-muted">
                            {worker.ownedPaths?.length
                              ? `sahiplik: ${worker.ownedPaths.join(', ')}`
                              : ''}
                            {worker.ownedPaths?.length && worker.branchName ? ' · ' : ''}
                            {worker.branchName ?? ''}
                            {isMerged ? ' · Birleştirildi' : isConflict ? ' · Çakışma var' : ''}
                          </div>
                        )}
                      </div>
                      {worker.branchName && !isMerged && (
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={mergingAll || mergingId === worker.workerId}
                          onClick={() => void handleMergeWorker(worker.workerId, worker.title)}
                        >
                          <GitMerge className="size-3" aria-hidden="true" />
                          {mergingId === worker.workerId ? 'Birleştiriliyor…' : 'Birleştir'}
                        </Button>
                      )}
                      {isMerged && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-400">
                          <CheckCircle2 className="size-3" />
                          Birleştirildi
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Ortak Koordinasyon Mesaj Panosu */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[10.5px] font-medium text-foreground-muted">
                <MessageSquare className="size-3" aria-hidden="true" />
                <span>Ortak koordinasyon panosu</span>
              </div>
              {board.length === 0 ? (
                <div className="text-[11px] text-foreground-muted">
                  Henüz pano notu yok. Şef, işçiler ve müfettiş kilometre taşlarını buraya yazar.
                </div>
              ) : (
                <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                  {board.slice(-15).map((msg) => (
                    <div
                      key={msg.id}
                      className="rounded bg-background/60 px-2 py-1 text-[11px] leading-snug"
                    >
                      <span className="font-semibold text-sky-300">{msg.author}</span>
                      {msg.to ? (
                        <span className="text-foreground-muted"> → {msg.to}</span>
                      ) : null}
                      <span className="text-foreground-muted">: </span>
                      <span className="text-foreground">{msg.text}</span>
                    </div>
                  ))}
                </div>
              )}
              <form
                className="flex items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handlePostBoard();
                }}
              >
                <Input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  placeholder="Takım panosuna not bırak…"
                  className="h-7 flex-1 text-xs"
                  disabled={posting}
                />
                <Button type="submit" size="xs" variant="secondary" disabled={posting || !draft.trim()}>
                  <Send className="size-3" aria-hidden="true" />
                  Gönder
                </Button>
              </form>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Klasik Orkestra Şeridi (Mevcut davranış aynen korunur) ───────────────────
  return (
    <div className="mx-3 mb-1.5 flex flex-col gap-1.5 rounded-md border border-violet-500/30 bg-violet-500/[0.08] px-2.5 py-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-foreground"
        >
          <GitBranch className="size-3.5 shrink-0 text-violet-400" aria-hidden="true" />
          <span className="font-medium">Orkestra Takımı</span>
          <span className="truncate text-[11px] text-foreground-muted">
            {session.settings.isolateWorktrees ? 'İzole çalışma kopyaları açık' : 'Ortak klasör'}
            {isolatedWorkers.length > 0 ? ` · ${isolatedWorkers.length} dal` : ''}
            {pendingMergeCount > 0 ? ` (${pendingMergeCount} birleştirme bekliyor)` : ''}
            {board.length > 0 ? ` · ${board.length} pano notu` : ''}
          </span>
        </button>
        {pendingMergeCount > 0 && (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={mergingAll || mergingId !== null}
            onClick={() => void handleMergeAll()}
          >
            <GitMerge className="size-3" aria-hidden="true" />
            {mergingAll ? 'Birleştiriliyor…' : `Tümünü birleştir (${pendingMergeCount})`}
          </Button>
        )}
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-label={expanded ? 'Orkestra panosunu daralt' : 'Orkestra panosunu aç'}
          className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
        >
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
        </button>
      </div>

      {expanded && (
        <div className="flex flex-col gap-2 border-t border-violet-500/20 pt-2">
          {isolatedWorkers.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-foreground-muted">
                İzole işçi dalları
              </div>
              {isolatedWorkers.map((worker) => {
                const isMerged =
                  worker.mergeStatus === 'merged' || worker.mergeStatus === 'cleaned';
                const isConflict = worker.mergeStatus === 'conflict';
                return (
                  <div
                    key={worker.workerId}
                    className="flex items-center justify-between gap-2 rounded bg-background/50 px-2 py-1 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">{worker.title}</div>
                      <div className="truncate font-mono text-[10px] text-foreground-muted">
                        {worker.branchName}
                        {isMerged ? ' · Birleştirildi' : isConflict ? ' · Çakışma var' : ''}
                      </div>
                    </div>
                    {!isMerged && (
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={mergingAll || mergingId === worker.workerId}
                        onClick={() => void handleMergeWorker(worker.workerId, worker.title)}
                      >
                        <GitMerge className="size-3" aria-hidden="true" />
                        {mergingId === worker.workerId ? 'Birleştiriliyor…' : 'Birleştir'}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground-muted">
              <MessageSquare className="size-3" aria-hidden="true" />
              <span>Ortak mesaj panosu</span>
            </div>
            {board.length === 0 ? (
              <div className="text-[11px] text-foreground-muted">
                Henüz pano notu yok. Şef ve işçiler birbirleriyle burada haberleşir.
              </div>
            ) : (
              <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                {board.slice(-15).map((msg) => (
                  <div
                    key={msg.id}
                    className="rounded bg-background/50 px-2 py-1 text-[11px] leading-snug"
                  >
                    <span className="font-semibold text-violet-300">{msg.author}</span>
                    {msg.to ? (
                      <span className="text-foreground-muted"> → {msg.to}</span>
                    ) : null}
                    <span className="text-foreground-muted">: </span>
                    <span className="text-foreground">{msg.text}</span>
                  </div>
                ))}
              </div>
            )}
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void handlePostBoard();
              }}
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Ortak panoya not bırak…"
                className="h-7 flex-1 text-xs"
                disabled={posting}
              />
              <Button type="submit" size="xs" variant="secondary" disabled={posting || !draft.trim()}>
                <Send className="size-3" aria-hidden="true" />
                Gönder
              </Button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
