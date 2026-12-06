import {
  ArrowRight,
  BookOpen,
  Check,
  Crown,
  FlaskConical,
  GitBranch,
  Layers,
  Lock,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AgentIcon } from '@core/features/agents/contributions/browser/agent-icon';
import type { OrchestraSettings, OrchestraWorkerAgent } from '@core/features/orchestra/api/orchestra';
import {
  capAntigravityModelEffort,
  usableOrchestraModels,
} from '@core/features/orchestra/api/orchestra-models';
import {
  analyzeBlueprintEconomics,
  DEFAULT_OFF_LIMITS_PATTERNS,
  resolveTeamBlueprintPreset,
  sanitizeTeamBlueprint,
  TEAM_BLUEPRINT_PRESETS,
  type OrchestraTeamBlueprint,
  type OrchestraTeamRoleSlot,
  type TeamCandidateAgent,
  type TeamEffortLevel,
} from '@core/features/orchestra/api/orchestra-team-blueprint';
import { useLocalStorage } from '@core/primitives/react-hooks/browser/useLocalStorage';

const STORAGE_KEY = 'sovra:agent-team-blueprint:v1';

interface StoredTeamBlueprintPrefs {
  blueprint: OrchestraTeamBlueprint | null;
  maxParallel: number;
  isolateWorktrees: boolean;
  autoApproveWorkers: boolean;
}

const DEFAULT_STORED_PREFS: StoredTeamBlueprintPrefs = {
  blueprint: null,
  maxParallel: 3,
  isolateWorktrees: true,
  autoApproveWorkers: true,
};

/**
 * Üç katmanlı Ajan Takımı ikonu (Neon mavi · Hydrogen zümrüt · Carbon mercan düğümleri).
 * Sol sağlayıcı şeridinde ve aktif sohbet tetikleyicisinde net biçimde seçilir.
 */
export function AgentTeamIcon({
  size = 16,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M12 6.5L6.5 16.5M12 6.5L17.5 16.5M8.5 17.5H15.5"
        stroke="currentColor"
        strokeOpacity="0.48"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <circle cx="12" cy="5.5" r="3" fill="#3b82f6" />
      <circle cx="5.5" cy="17.5" r="3" fill="#10b981" />
      <circle cx="18.5" cy="17.5" r="3" fill="#ef4444" />
      <circle cx="12" cy="5.5" r="1.15" fill="#eff6ff" />
      <circle cx="5.5" cy="17.5" r="1.15" fill="#ecfdf5" />
      <circle cx="18.5" cy="17.5" r="1.15" fill="#fef2f2" />
    </svg>
  );
}

interface RoleModelChoice {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
  label: string;
}

function buildRoleModelChoices(candidates: readonly TeamCandidateAgent[]): RoleModelChoice[] {
  const choices: RoleModelChoice[] = [];
  for (const agent of candidates) {
    const usable = usableOrchestraModels(agent.providerId, agent.models);
    if (usable.length === 0) {
      choices.push({
        key: `${agent.providerId}::__default__`,
        providerId: agent.providerId,
        providerName: agent.name,
        modelId: '__default__',
        modelName: 'Varsayılan',
        label: `${agent.name} · Varsayılan`,
      });
      continue;
    }
    const seen = new Set<string>();
    for (const model of usable) {
      const cappedId =
        agent.providerId === 'antigravity' ? capAntigravityModelEffort(model.id) : model.id;
      if (seen.has(cappedId)) continue;
      seen.add(cappedId);
      const displayName =
        cappedId === model.id
          ? model.name
          : (usable.find((item) => item.id === cappedId)?.name ??
            model.name.replace(/\s*\(?(?:xhigh|extra[- ]?high|max|en yüksek)\)?/gi, ' (High)'));
      choices.push({
        key: `${agent.providerId}::${cappedId}`,
        providerId: agent.providerId,
        providerName: agent.name,
        modelId: cappedId,
        modelName: displayName,
        label: `${agent.name} · ${displayName}`,
      });
    }
  }
  return choices;
}

function compactModelName(
  slot: OrchestraTeamRoleSlot,
  candidates: readonly TeamCandidateAgent[]
): string {
  const provider = candidates.find((c) => c.providerId === slot.providerId);
  const found = provider?.models.find((m) => m.id === slot.modelId);
  if (found) return found.name;
  if (slot.modelId === '__default__') return provider?.name ?? slot.providerId;
  return slot.modelId
    .replace(/^gemini-4-/i, 'Gemini 4 ')
    .replace(/^claude-/i, 'Claude ')
    .replace(/-high$/i, ' (High)')
    .replace(/-medium$/i, ' (Medium)')
    .replace(/-low$/i, ' (Low)');
}

export function buildTeamOrchestraSettings(input: {
  blueprint: OrchestraTeamBlueprint;
  candidates: readonly OrchestraWorkerAgent[];
  maxParallel: number;
  isolateWorktrees: boolean;
  autoApproveWorkers: boolean;
}): OrchestraSettings {
  const { blueprint, candidates, maxParallel, isolateWorktrees, autoApproveWorkers } = input;
  const leadModel =
    blueprint.lead.modelId === '__default__'
      ? null
      : blueprint.lead.providerId === 'antigravity'
        ? capAntigravityModelEffort(blueprint.lead.modelId)
        : blueprint.lead.modelId;
  return {
    conductorProviderId: blueprint.lead.providerId,
    conductorModel: leadModel,
    workers:
      candidates.length > 0
        ? [...candidates]
        : [
            {
              providerId: blueprint.lead.providerId,
              name: blueprint.lead.providerId,
              models: leadModel ? [{ id: leadModel, name: leadModel }] : [],
            },
          ],
    maxParallel,
    autoApproveWorkers,
    isolateWorktrees,
    routingNotes: '',
    teamBlueprint: {
      ...blueprint,
      enabled: true,
      offLimitsPatterns: blueprint.offLimitsPatterns?.length
        ? blueprint.offLimitsPatterns
        : [...DEFAULT_OFF_LIMITS_PATTERNS],
    },
  };
}

export interface AgentTeamPickerPanelProps {
  candidates: readonly OrchestraWorkerAgent[];
  activeBlueprint: OrchestraTeamBlueprint | null;
  activeMaxParallel?: number;
  activeIsolateWorktrees?: boolean;
  activeAutoApprove?: boolean;
  isBusy?: boolean;
  hasMessages?: boolean;
  onActivateTeam: (input: {
    blueprint: OrchestraTeamBlueprint;
    settings: OrchestraSettings;
  }) => Promise<void>;
  onExitTeamMode?: () => Promise<void>;
  onClose: () => void;
}

export function AgentTeamPickerPanel({
  candidates,
  activeBlueprint,
  activeMaxParallel,
  activeIsolateWorktrees,
  activeAutoApprove,
  isBusy = false,
  hasMessages = false,
  onActivateTeam,
  onExitTeamMode,
  onClose,
}: AgentTeamPickerPanelProps) {
  const [stored, setStored] = useLocalStorage<StoredTeamBlueprintPrefs>(
    STORAGE_KEY,
    DEFAULT_STORED_PREFS
  );

  const defaultBlueprint = useMemo(
    () => resolveTeamBlueprintPreset('gemini-4-trinity', candidates),
    [candidates]
  );

  const initialBlueprint = useMemo(() => {
    const source = activeBlueprint ?? stored.blueprint ?? defaultBlueprint;
    return sanitizeTeamBlueprint(source, candidates);
  }, [activeBlueprint, stored.blueprint, defaultBlueprint, candidates]);

  const [draft, setDraft] = useState<OrchestraTeamBlueprint>(initialBlueprint);
  const [maxParallel, setMaxParallel] = useState<number>(
    activeMaxParallel ?? stored.maxParallel ?? 3
  );
  const [isolateWorktrees, setIsolateWorktrees] = useState<boolean>(
    activeIsolateWorktrees ?? stored.isolateWorktrees ?? true
  );
  const [autoApproveWorkers, setAutoApproveWorkers] = useState<boolean>(
    activeAutoApprove ?? stored.autoApproveWorkers ?? true
  );
  const [submitting, setSubmitting] = useState(false);

  // Aktif oturum değiştiğinde taslağı güncel tut.
  useEffect(() => {
    setDraft(initialBlueprint);
  }, [initialBlueprint]);

  const roleChoices = useMemo(() => buildRoleModelChoices(candidates), [candidates]);
  const economics = useMemo(() => analyzeBlueprintEconomics(draft), [draft]);

  const applyPreset = (presetId: string) => {
    const next = resolveTeamBlueprintPreset(presetId, candidates);
    setDraft({
      ...next,
      leadNoCodeEdit: draft.leadNoCodeEdit,
      maxFixRounds: draft.maxFixRounds,
      enforceProofGate: draft.enforceProofGate,
      offLimitsWall: draft.offLimitsWall,
      lockStablePrefix: draft.lockStablePrefix,
      enableScribeLoop: draft.enableScribeLoop,
      requireUserMergeApproval: draft.requireUserMergeApproval,
    });
  };

  const updateRoleSlot = (
    role: 'lead' | 'worker' | 'verifier' | 'scribe',
    patch: Partial<OrchestraTeamRoleSlot>
  ) => {
    setDraft((prev) => ({
      ...prev,
      [role]: { ...prev[role], ...patch },
    }));
  };

  const handleSlotModelChange = (
    role: 'lead' | 'worker' | 'verifier' | 'scribe',
    encodedKey: string
  ) => {
    const chosen = roleChoices.find((item) => item.key === encodedKey);
    if (!chosen) return;
    const inferredEffort: TeamEffortLevel =
      role === 'scribe'
        ? 'low'
        : /-medium$/i.test(chosen.modelId)
          ? 'medium'
          : /-low$/i.test(chosen.modelId)
            ? 'low'
            : 'high';
    updateRoleSlot(role, {
      providerId: chosen.providerId,
      modelId: chosen.modelId,
      effort: inferredEffort,
    });
  };

  const handleConfirm = async () => {
    if (submitting || isBusy || candidates.length === 0) return;
    setSubmitting(true);
    try {
      const cleanBlueprint = sanitizeTeamBlueprint(draft, candidates);
      setStored({
        blueprint: cleanBlueprint,
        maxParallel,
        isolateWorktrees,
        autoApproveWorkers,
      });
      const settings = buildTeamOrchestraSettings({
        blueprint: cleanBlueprint,
        candidates,
        maxParallel,
        isolateWorktrees,
        autoApproveWorkers,
      });
      await onActivateTeam({ blueprint: cleanBlueprint, settings });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const isActive = Boolean(activeBlueprint?.enabled);

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-(--em-surface) text-foreground"
      data-agent-team-panel="true"
    >
      {/* Üst 3 renkli Blueprint vurgu şeridi */}
      <div
        className="h-[2.5px] w-full shrink-0"
        style={{
          background:
            'linear-gradient(90deg, #3b82f6 0%, #3b82f6 33%, #10b981 33%, #10b981 66%, #ef4444 66%, #ef4444 100%)',
        }}
      />

      {/* Üst Başlık ve Hazır Takım Ön Ayarları */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-gradient-to-r from-blue-500/[0.06] via-emerald-500/[0.04] to-rose-500/[0.05] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-background/70 shadow-xs">
            <AgentTeamIcon size={17} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[13px] font-semibold tracking-tight text-foreground">
                Ajan Takımı
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400">
                <Zap className="size-2.5" />
                -%{economics.estimatedSavingsPct} kota
              </span>
              {isActive && (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
                  Aktif
                </span>
              )}
            </div>
            <p className="truncate text-[11px] text-foreground-muted">
              Şef planlar · işçiler paralel kodlar · farklı model salt-okunur doğrular
            </p>
          </div>
        </div>

        {/* Ön ayar geçiş düğmeleri */}
        <div
          className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/60 p-0.5"
          role="group"
          aria-label="Takım şablonları"
        >
          {TEAM_BLUEPRINT_PRESETS.map((preset) => {
            const selected = draft.presetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                title={preset.tagline}
                onClick={() => applyPreset(preset.id)}
                className={
                  selected
                    ? 'cursor-pointer rounded-md bg-foreground/[0.13] px-2 py-1 text-[10.5px] font-semibold text-foreground shadow-2xs transition-colors'
                    : 'cursor-pointer rounded-md px-2 py-1 text-[10.5px] font-medium text-foreground-muted transition-colors hover:bg-foreground/[0.06] hover:text-foreground'
                }
              >
                {preset.shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      {/* Ana İçerik: Canlı Akış Şeması + 4 Rol Kartı + Koruma Çipleri */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3.5 py-2.5">
        {/* Mini Görsel Mimari Akış Şeridi */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-border/70 bg-background/45 px-2.5 py-1.5 text-[10.5px]">
          <div className="flex flex-wrap items-center gap-1">
            <span className="inline-flex items-center gap-1 rounded-md bg-blue-500/12 px-1.5 py-0.5 font-medium text-blue-300">
              <span className="size-1.5 rounded-full bg-blue-400" />
              01 Şef
            </span>
            <ArrowRight className="size-3 text-foreground-passive" />
            <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-1.5 py-0.5 font-medium text-emerald-300">
              <span className="size-1.5 rounded-full bg-emerald-400" />
              02 Paralel İşçiler
            </span>
            <ArrowRight className="size-3 text-foreground-passive" />
            <span className="inline-flex items-center gap-1 rounded-md bg-rose-500/12 px-1.5 py-0.5 font-medium text-rose-300">
              <span className="size-1.5 rounded-full bg-rose-400" />
              03 Müfettiş
            </span>
            <ArrowRight className="size-3 text-foreground-passive" />
            <span
              className={
                draft.enableScribeLoop
                  ? 'inline-flex items-center gap-1 rounded-md bg-amber-500/12 px-1.5 py-0.5 font-medium text-amber-300'
                  : 'inline-flex items-center gap-1 rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-foreground-passive line-through'
              }
            >
              <span className="size-1.5 rounded-full bg-amber-400" />
              04 Yazman
            </span>
            <ArrowRight className="size-3 text-foreground-passive" />
            <span className="inline-flex items-center gap-1 rounded-md bg-foreground/[0.09] px-1.5 py-0.5 font-medium text-foreground">
              Onayın
            </span>
          </div>
          <span className="text-[10px] font-medium text-emerald-400/90">
            {economics.sealedLeakCount}/{economics.totalLeakCount} sızıntı kapalı
          </span>
        </div>

        {/* 4 Rol Kartı (2×2 Blueprint Izgarası) */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <RoleTierCard
            index="01"
            title="Şef · Koordinatör"
            subtitle="Planlar, çakışmasız klasörlere böler, karar verir"
            accent="blue"
            icon={<Crown className="size-3.5 text-blue-400" />}
            badges={[
              'HIGH · XHigh kapalı',
              draft.leadNoCodeEdit ? 'Kod yazmaz' : 'Kod yazabilir',
            ]}
            slot={draft.lead}
            choices={roleChoices}
            candidates={candidates}
            onChangeModel={(key) => handleSlotModelChange('lead', key)}
            onChangeEffort={(effort) => updateRoleSlot('lead', { effort })}
            allowedEfforts={['medium', 'high']}
          />

          <RoleTierCard
            index="02"
            title="Paralel İşçiler"
            subtitle="Aynı anda ayrı klasörlerde kod ve test yazar"
            accent="emerald"
            icon={<Layers className="size-3.5 text-emerald-400" />}
            badges={[
              economics.workerIsCheaperTier ? '-%50 işçi maliyeti' : 'Özel katman',
              isolateWorktrees ? 'İzole Git dalı' : 'Ortak klasör',
            ]}
            slot={draft.worker}
            choices={roleChoices}
            candidates={candidates}
            onChangeModel={(key) => handleSlotModelChange('worker', key)}
            onChangeEffort={(effort) => updateRoleSlot('worker', { effort })}
            allowedEfforts={['medium', 'high']}
          />

          <RoleTierCard
            index="03"
            title="Bağımsız Müfettiş"
            subtitle="Koda dokunmadan diff inceler, testleri baştan koşar"
            accent="rose"
            icon={<ShieldCheck className="size-3.5 text-rose-400" />}
            badges={[
              'Salt-okunur',
              economics.verifierIsIndependent ? 'Sıfır önyargı ✓' : 'İşçiyle aynı model!',
            ]}
            badgeWarning={!economics.verifierIsIndependent}
            slot={draft.verifier}
            choices={roleChoices}
            candidates={candidates}
            onChangeModel={(key) => handleSlotModelChange('verifier', key)}
            onChangeEffort={(effort) => updateRoleSlot('verifier', { effort })}
            allowedEfforts={['medium', 'high']}
          />

          <RoleTierCard
            index="04"
            title="Yazman · Hafıza"
            subtitle="Dersleri hafızaya ve devir notuna işler (2× hata yok)"
            accent="amber"
            icon={<BookOpen className="size-3.5 text-amber-400" />}
            badges={['En ucuz katman', draft.enableScribeLoop ? 'Aktif' : 'Kapalı']}
            dimmed={!draft.enableScribeLoop}
            slot={draft.scribe}
            choices={roleChoices}
            candidates={candidates}
            onChangeModel={(key) => handleSlotModelChange('scribe', key)}
            onChangeEffort={(effort) => updateRoleSlot('scribe', { effort })}
            allowedEfforts={['low', 'medium']}
            headerToggle={{
              checked: draft.enableScribeLoop,
              onToggle: () =>
                setDraft((prev) => ({ ...prev, enableScribeLoop: !prev.enableScribeLoop })),
            }}
          />
        </div>

        {/* Güvenlik Duvarı & Kota Kalkanı Çipleri */}
        <div className="rounded-lg border border-border/75 bg-background/40 p-2">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold tracking-wide text-foreground-muted uppercase">
              Güvenlik freni ve kota kalkanı
            </span>
            <div className="flex items-center gap-1.5 text-[10.5px] text-foreground-muted">
              <span>Paralel şerit:</span>
              <div className="inline-flex rounded-md border border-border/80 bg-background/70 p-0.5">
                {[
                  { value: 2, label: '2' },
                  { value: 3, label: '3' },
                  { value: 4, label: '4' },
                  { value: 0, label: '∞' },
                ].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setMaxParallel(opt.value)}
                    className={
                      maxParallel === opt.value
                        ? 'cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-500/20 text-emerald-300'
                        : 'cursor-pointer rounded px-1.5 py-0.5 text-[10px] text-foreground-muted hover:text-foreground'
                    }
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <GuardToggleChip
              active={draft.offLimitsWall}
              icon={<Lock className="size-3" />}
              label="Koruma duvarı (.env / gizli)"
              onClick={() =>
                setDraft((prev) => ({ ...prev, offLimitsWall: !prev.offLimitsWall }))
              }
            />
            <GuardToggleChip
              active={draft.enforceProofGate}
              icon={<FlaskConical className="size-3" />}
              label="Test geçmeden bitirme engeli"
              onClick={() =>
                setDraft((prev) => ({ ...prev, enforceProofGate: !prev.enforceProofGate }))
              }
            />
            <GuardToggleChip
              active={draft.lockStablePrefix}
              icon={<Sparkles className="size-3" />}
              label="4K+ önbellek kilidi (-%95)"
              onClick={() =>
                setDraft((prev) => ({ ...prev, lockStablePrefix: !prev.lockStablePrefix }))
              }
            />
            <GuardToggleChip
              active={isolateWorktrees}
              icon={<GitBranch className="size-3" />}
              label="İzole Git dalları"
              onClick={() => setIsolateWorktrees((v) => !v)}
            />
            <GuardToggleChip
              active={draft.leadNoCodeEdit}
              icon={<Crown className="size-3" />}
              label="Şef kod yazmasın"
              onClick={() =>
                setDraft((prev) => ({ ...prev, leadNoCodeEdit: !prev.leadNoCodeEdit }))
              }
            />
            <GuardToggleChip
              active={draft.requireUserMergeApproval}
              icon={<UserCheck className="size-3" />}
              label="Son onay bende"
              onClick={() =>
                setDraft((prev) => ({
                  ...prev,
                  requireUserMergeApproval: !prev.requireUserMergeApproval,
                }))
              }
            />
            <GuardToggleChip
              active={autoApproveWorkers}
              icon={<Check className="size-3" />}
              label="İşçilere otomatik araç izni"
              onClick={() => setAutoApproveWorkers((v) => !v)}
            />
          </div>
        </div>
      </div>

      {/* Alt Onay ve Başlatma Çubuğu */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/80 bg-(--em-surface-base) px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {isActive && onExitTeamMode ? (
            <button
              type="button"
              disabled={submitting || isBusy}
              onClick={() => {
                void onExitTeamMode().then(() => onClose());
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background/50 px-2 py-1 text-[11px] font-medium text-foreground-muted transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RotateCcw className="size-3" />
              Tekil moda dön
            </button>
          ) : (
            <span className="truncate text-[11px] text-foreground-muted">
              {candidates.length === 0
                ? 'Önce en az bir yapay zeka sağlayıcısı kurulu olmalı'
                : hasMessages
                  ? `Bağlam korunarak ${compactModelName(draft.lead, candidates)} şefliğinde geçilir`
                  : `Şef: ${compactModelName(draft.lead, candidates)} · Mevcut tekil modlar korunur`}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md border border-border/80 bg-transparent px-2.5 py-1 text-xs font-medium text-foreground-muted transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
          >
            Vazgeç
          </button>
          <button
            type="button"
            disabled={submitting || isBusy || candidates.length === 0}
            onClick={() => void handleConfirm()}
            data-agent-team-activate="true"
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-gradient-to-r from-blue-600 via-emerald-600 to-teal-600 px-3 py-1 text-xs font-semibold text-white shadow-xs transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Sparkles className="size-3" />
            {submitting
              ? 'Hazırlanıyor…'
              : isActive
                ? 'Takımı Güncelle'
                : 'Ajan Takımını Başlat'}
          </button>
        </div>
      </div>
    </div>
  );
}

const ACCENT_CARD_CLASSES = {
  blue: 'border-blue-500/25 bg-gradient-to-br from-blue-500/[0.07] via-background/60 to-background/40',
  emerald:
    'border-emerald-500/25 bg-gradient-to-br from-emerald-500/[0.07] via-background/60 to-background/40',
  rose: 'border-rose-500/25 bg-gradient-to-br from-rose-500/[0.07] via-background/60 to-background/40',
  amber:
    'border-amber-500/25 bg-gradient-to-br from-amber-500/[0.07] via-background/60 to-background/40',
} as const;

const ACCENT_NUM_CLASSES = {
  blue: 'bg-blue-500/20 text-blue-300',
  emerald: 'bg-emerald-500/20 text-emerald-300',
  rose: 'bg-rose-500/20 text-rose-300',
  amber: 'bg-amber-500/20 text-amber-300',
} as const;

function RoleTierCard({
  index,
  title,
  subtitle,
  accent,
  icon,
  badges,
  badgeWarning = false,
  dimmed = false,
  slot,
  choices,
  candidates,
  onChangeModel,
  onChangeEffort,
  allowedEfforts,
  headerToggle,
}: {
  index: string;
  title: string;
  subtitle: string;
  accent: keyof typeof ACCENT_CARD_CLASSES;
  icon: React.ReactNode;
  badges: readonly string[];
  badgeWarning?: boolean;
  dimmed?: boolean;
  slot: OrchestraTeamRoleSlot;
  choices: readonly RoleModelChoice[];
  candidates: readonly TeamCandidateAgent[];
  onChangeModel: (encodedKey: string) => void;
  onChangeEffort: (effort: TeamEffortLevel) => void;
  allowedEfforts: readonly TeamEffortLevel[];
  headerToggle?: { checked: boolean; onToggle: () => void };
}) {
  const currentKey = `${slot.providerId}::${slot.modelId}`;
  const hasExactChoice = choices.some((item) => item.key === currentKey);

  return (
    <div
      className={`flex flex-col gap-1.5 rounded-lg border p-2.5 transition-opacity ${ACCENT_CARD_CLASSES[accent]} ${dimmed ? 'opacity-55' : ''}`}
    >
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`inline-flex h-4 items-center rounded px-1 font-mono text-[9.5px] font-bold ${ACCENT_NUM_CLASSES[accent]}`}
          >
            {index}
          </span>
          {icon}
          <span className="truncate text-[12px] font-semibold text-foreground">{title}</span>
        </div>
        {headerToggle && (
          <button
            type="button"
            role="switch"
            aria-checked={headerToggle.checked}
            onClick={headerToggle.onToggle}
            className={
              headerToggle.checked
                ? 'cursor-pointer rounded-full border border-amber-500/40 bg-amber-500/20 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-300'
                : 'cursor-pointer rounded-full border border-border bg-background/60 px-1.5 py-0.5 text-[9.5px] font-medium text-foreground-muted'
            }
          >
            {headerToggle.checked ? 'Açık' : 'Kapalı'}
          </button>
        )}
      </div>

      {/* Model seçici + efor kademesi */}
      <div className="flex items-center gap-1.5">
        <div className="relative flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border/80 bg-background/75 px-2 py-1">
          <AgentIcon id={slot.providerId} size={13} className="shrink-0 rounded-xs" />
          <select
            aria-label={`${title} modeli`}
            value={hasExactChoice ? currentKey : (choices[0]?.key ?? currentKey)}
            onChange={(event) => onChangeModel(event.target.value)}
            className="min-w-0 flex-1 cursor-pointer truncate bg-transparent text-[11px] font-medium text-foreground outline-none"
          >
            {!hasExactChoice && (
              <option value={currentKey} className="bg-neutral-900 text-white">
                {compactModelName(slot, candidates)}
              </option>
            )}
            {choices.map((choice) => (
              <option
                key={choice.key}
                value={choice.key}
                className="bg-neutral-900 text-white"
              >
                {choice.label}
              </option>
            ))}
          </select>
        </div>

        {/* Efor kademesi (asla XHigh değil) */}
        <div
          className="inline-flex shrink-0 rounded-md border border-border/80 bg-background/70 p-0.5"
          role="group"
          aria-label={`${title} düşünme seviyesi`}
        >
          {allowedEfforts.map((level) => {
            const picked = slot.effort === level;
            const label = level === 'high' ? 'High' : level === 'medium' ? 'Med' : 'Low';
            return (
              <button
                key={level}
                type="button"
                onClick={() => onChangeEffort(level)}
                className={
                  picked
                    ? 'cursor-pointer rounded bg-foreground/[0.14] px-1.5 py-0.5 text-[9.5px] font-semibold text-foreground'
                    : 'cursor-pointer rounded px-1.5 py-0.5 text-[9.5px] text-foreground-muted hover:text-foreground'
                }
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Rozetler + kısa açıklama */}
      <div className="flex flex-wrap items-center gap-1">
        {badges.map((badge, idx) => (
          <span
            key={badge}
            className={
              badgeWarning && idx === 1
                ? 'rounded bg-amber-500/20 px-1.5 py-0.5 text-[9.5px] font-semibold text-amber-300'
                : 'rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[9.5px] font-medium text-foreground-muted'
            }
          >
            {badge}
          </span>
        ))}
      </div>
      <p className="text-[10.5px] leading-snug text-foreground-muted">{subtitle}</p>
    </div>
  );
}

function GuardToggleChip({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={
        active
          ? 'inline-flex cursor-pointer items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 text-[10.5px] font-medium text-emerald-300 transition-colors hover:bg-emerald-500/18'
          : 'inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/75 bg-background/50 px-2 py-1 text-[10.5px] font-medium text-foreground-muted transition-colors hover:bg-foreground/[0.06] hover:text-foreground'
      }
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}
