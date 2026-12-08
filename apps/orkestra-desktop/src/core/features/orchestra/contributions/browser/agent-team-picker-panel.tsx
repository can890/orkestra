import {
  AlertTriangle,
  Check,
  Crown,
  FlaskConical,
  GitBranch,
  Lock,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AgentIcon } from '@core/features/agents/contributions/browser/agent-icon';
import type { OrchestraSettings, OrchestraWorkerAgent } from '@core/features/orchestra/api/orchestra';
import { usableOrchestraModels } from '@core/features/orchestra/api/orchestra-models';
import {
  analyzeBlueprintEconomics,
  baseModelFamily,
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

type RoleKey = 'lead' | 'worker' | 'verifier' | 'scribe';
type PanelSection = RoleKey | 'guardrails';

/**
 * Sade, tek renkli üç düğümlü Ajan Takımı ikonu.
 * Sol sağlayıcı şeridinde ve aktif sohbet tetikleyicisinde diğer ikonlarla aynı çizgide durur.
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
        d="M12 7.5L6.75 16.25M12 7.5L17.25 16.25M8.75 17.5H15.25"
        stroke="currentColor"
        strokeOpacity="0.55"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <circle cx="12" cy="5.5" r="2.75" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="5.5" cy="17.5" r="2.75" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="18.5" cy="17.5" r="2.75" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

interface GroupedProviderModel {
  familyKey: string;
  providerId: string;
  baseName: string;
  /** Her düşünme seviyesi (low/medium/high) için eşleşen gerçek model kimliği. */
  variants: Partial<Record<TeamEffortLevel, string>>;
  defaultModelId: string;
  hasEmbeddedEfforts: boolean;
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max|ultra)$/i;
const DISPLAY_EFFORT_PARENS_RE =
  /\s*\((?:low|medium|high|xhigh|extra[- ]?high|max|ultra|düşük|orta|yüksek|çok yüksek|en yüksek)\)\s*$/i;

function effortFromId(modelId: string): TeamEffortLevel | null {
  const match = modelId.match(EFFORT_SUFFIX_RE);
  if (!match) return null;
  const token = match[1]!.toLowerCase();
  if (token === 'low') return 'low';
  if (token === 'medium') return 'medium';
  if (token === 'high') return 'high';
  if (token === 'xhigh') return 'xhigh';
  return 'max';
}

function stripDisplayEffort(name: string): string {
  return name.replace(DISPLAY_EFFORT_PARENS_RE, '').trim() || name;
}

const EFFORT_ORDER: readonly TeamEffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function providerSeparateEfforts(providerId: string): readonly TeamEffortLevel[] {
  switch (providerId) {
    case 'claude':
    case 'codex':
      return ['low', 'medium', 'high', 'xhigh', 'max'];
    case 'kimi':
      return ['low', 'high', 'max'];
    default:
      return ['low', 'medium', 'high', 'xhigh'];
  }
}

/**
 * Bir sağlayıcının modellerini normal model seçicideki gibi taban model adıyla gruplar.
 * Böylece "Gemini 4 Neon (Düşük/Orta/Yüksek/Çok Yüksek)" tek temiz satır olur,
 * tüm desteklenen efor kademeleri eksiksiz alttaki düşünme şeridinde açılır.
 */
function buildGroupedModelsForProvider(agent: TeamCandidateAgent): GroupedProviderModel[] {
  const usable = usableOrchestraModels(agent.providerId, agent.models);
  if (usable.length === 0) {
    const separate = providerSeparateEfforts(agent.providerId);
    const variants: Partial<Record<TeamEffortLevel, string>> = {};
    for (const level of separate) variants[level] = '__default__';
    return [
      {
        familyKey: `${agent.providerId}::__default__`,
        providerId: agent.providerId,
        baseName: 'Varsayılan model',
        variants,
        defaultModelId: '__default__',
        hasEmbeddedEfforts: false,
      },
    ];
  }

  const byFamily = new Map<string, GroupedProviderModel>();
  for (const model of usable) {
    const embeddedEffort = effortFromId(model.id);
    const family = embeddedEffort ? baseModelFamily(model.id) : model.id.toLowerCase();
    const familyKey = `${agent.providerId}::${family}`;
    const cleanName = stripDisplayEffort(model.name);

    let group = byFamily.get(familyKey);
    if (!group) {
      group = {
        familyKey,
        providerId: agent.providerId,
        baseName: cleanName,
        variants: {},
        defaultModelId: model.id,
        hasEmbeddedEfforts: Boolean(embeddedEffort),
      };
      byFamily.set(familyKey, group);
    }

    if (embeddedEffort) {
      group.hasEmbeddedEfforts = true;
      if (!group.variants[embeddedEffort]) {
        group.variants[embeddedEffort] = model.id;
      }
      if (embeddedEffort === 'high') {
        group.defaultModelId = model.id;
      }
    } else {
      for (const level of providerSeparateEfforts(agent.providerId)) {
        group.variants[level] = model.id;
      }
      group.defaultModelId = model.id;
    }
  }

  return Array.from(byFamily.values());
}

function availableEffortsForGroup(group: GroupedProviderModel | null, providerId: string): TeamEffortLevel[] {
  if (!group) return [...providerSeparateEfforts(providerId)];
  const list = EFFORT_ORDER.filter((level) => Boolean(group.variants[level]));
  return list.length > 0 ? list : [...providerSeparateEfforts(providerId)];
}

function resolveModelIdForEffort(group: GroupedProviderModel, effort: TeamEffortLevel): string {
  if (!group.hasEmbeddedEfforts) return group.defaultModelId;
  return (
    group.variants[effort] ??
    group.variants.high ??
    group.variants.xhigh ??
    group.variants.medium ??
    group.variants.low ??
    group.variants.max ??
    group.defaultModelId
  );
}

function compactSlotSummary(
  slot: OrchestraTeamRoleSlot,
  candidates: readonly TeamCandidateAgent[]
): string {
  const provider = candidates.find((c) => c.providerId === slot.providerId);
  const found = provider?.models.find((m) => m.id === slot.modelId);
  const rawName = found
    ? stripDisplayEffort(found.name)
    : slot.modelId === '__default__'
      ? (provider?.name ?? slot.providerId)
      : slot.modelId
          .replace(/^gemini-4-/i, 'Gemini 4 ')
          .replace(/^claude-/i, 'Claude ')
          .replace(EFFORT_SUFFIX_RE, '');
  return `${rawName} · ${EFFORT_LABELS[slot.effort]}`;
}

function tinySlotName(
  slot: OrchestraTeamRoleSlot,
  candidates: readonly TeamCandidateAgent[]
): string {
  const provider = candidates.find((c) => c.providerId === slot.providerId);
  const found = provider?.models.find((m) => m.id === slot.modelId);
  const raw = found ? stripDisplayEffort(found.name) : slot.modelId.replace(EFFORT_SUFFIX_RE, '');
  return raw
    .replace(/^Gemini\s*4\s*/i, '')
    .replace(/^Claude\s*/i, '')
    .replace(/^GPT-/i, '')
    .trim();
}

export function buildTeamOrchestraSettings(input: {
  blueprint: OrchestraTeamBlueprint;
  candidates: readonly OrchestraWorkerAgent[];
  maxParallel: number;
  isolateWorktrees: boolean;
  autoApproveWorkers: boolean;
}): OrchestraSettings {
  const { blueprint, candidates, maxParallel, isolateWorktrees, autoApproveWorkers } = input;
  const leadModel = blueprint.lead.modelId === '__default__' ? null : blueprint.lead.modelId;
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

const ROLE_META: ReadonlyArray<{
  key: RoleKey;
  num: string;
  title: string;
  hint: string;
}> = [
  {
    key: 'lead',
    num: '01',
    title: 'Şef · Planlayıcı',
    hint: 'Planlar ve karar verir · kod yazmaz',
  },
  {
    key: 'worker',
    num: '02',
    title: 'Paralel İşçiler',
    hint: 'Ayrı klasörlerde yarı maliyetle kodlar',
  },
  {
    key: 'verifier',
    num: '03',
    title: 'Müfettiş',
    hint: 'Farklı model · salt-okunur doğrular',
  },
  {
    key: 'scribe',
    num: '04',
    title: 'Yazman',
    hint: 'En ucuz model · ders ve devir notu',
  },
];

const EFFORT_LABELS: Record<TeamEffortLevel, string> = {
  low: 'Düşük',
  medium: 'Orta',
  high: 'Yüksek',
  xhigh: 'Çok yüksek',
  max: 'En yüksek',
};

const PRESET_SHORT_LABELS: Record<string, string> = {
  'gemini-4-trinity': 'Gemini 4',
  'cross-provider-elite': 'Karma',
  'eco-turbo': 'Ekonomik',
};

export function AgentTeamPickerPanel({
  candidates,
  activeBlueprint,
  activeMaxParallel,
  activeIsolateWorktrees,
  activeAutoApprove,
  isBusy = false,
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
  const [selectedSection, setSelectedSection] = useState<PanelSection>('lead');
  const [browsedProviderId, setBrowsedProviderId] = useState<string>(
    () => initialBlueprint.lead.providerId
  );
  const [modelSearch, setModelSearch] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setDraft(initialBlueprint);
  }, [initialBlueprint]);

  const selectSection = (section: PanelSection) => {
    setSelectedSection(section);
    if (section !== 'guardrails') {
      setBrowsedProviderId(draft[section].providerId);
      setModelSearch('');
    }
  };

  const economics = useMemo(() => analyzeBlueprintEconomics(draft), [draft]);

  const groupedByProvider = useMemo(() => {
    const map = new Map<string, GroupedProviderModel[]>();
    for (const agent of candidates) {
      map.set(agent.providerId, buildGroupedModelsForProvider(agent));
    }
    return map;
  }, [candidates]);

  const activeRoleKey: RoleKey | null =
    selectedSection === 'guardrails' ? null : selectedSection;
  const activeRoleMeta = activeRoleKey
    ? ROLE_META.find((item) => item.key === activeRoleKey)!
    : null;
  const activeSlot = activeRoleKey ? draft[activeRoleKey] : null;

  const visibleModels = useMemo(() => {
    const query = modelSearch.trim().toLocaleLowerCase('tr-TR');
    if (query) {
      const all: GroupedProviderModel[] = [];
      for (const list of groupedByProvider.values()) {
        for (const item of list) {
          const providerName =
            candidates.find((c) => c.providerId === item.providerId)?.name ?? item.providerId;
          if (`${item.baseName} ${providerName} ${item.familyKey}`.toLocaleLowerCase('tr-TR').includes(query)) {
            all.push(item);
          }
        }
      }
      return all;
    }
    const targetProvider =
      groupedByProvider.has(browsedProviderId)
        ? browsedProviderId
        : (candidates[0]?.providerId ?? browsedProviderId);
    return groupedByProvider.get(targetProvider) ?? [];
  }, [modelSearch, groupedByProvider, browsedProviderId, candidates]);

  const selectedModelGroup = useMemo(() => {
    if (!activeSlot) return null;
    const providerList = groupedByProvider.get(activeSlot.providerId) ?? [];
    const family = baseModelFamily(activeSlot.modelId);
    return (
      providerList.find(
        (group) =>
          group.familyKey === `${activeSlot.providerId}::${family}` ||
          Object.values(group.variants).includes(activeSlot.modelId)
      ) ?? null
    );
  }, [activeSlot, groupedByProvider]);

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
    if (selectedSection !== 'guardrails') {
      setBrowsedProviderId(next[selectedSection].providerId);
    }
  };

  const selectModelForActiveRole = (group: GroupedProviderModel) => {
    if (!activeRoleKey) return;
    const supported = availableEffortsForGroup(group, group.providerId);
    const currentEffort = draft[activeRoleKey].effort;
    const nextEffort = supported.includes(currentEffort)
      ? currentEffort
      : supported.includes('high')
        ? 'high'
        : (supported[supported.length - 1] ?? 'high');
    const modelId = resolveModelIdForEffort(group, nextEffort);
    setDraft((prev) => ({
      ...prev,
      [activeRoleKey]: {
        providerId: group.providerId,
        modelId,
        effort: nextEffort,
      },
    }));
  };

  const activeAvailableEfforts = useMemo(
    () =>
      activeSlot
        ? availableEffortsForGroup(selectedModelGroup, activeSlot.providerId)
        : (['low', 'medium', 'high', 'xhigh'] as TeamEffortLevel[]),
    [activeSlot, selectedModelGroup]
  );

  const selectEffortForActiveRole = (effort: TeamEffortLevel) => {
    if (!activeRoleKey) return;
    setDraft((prev) => {
      const slot = prev[activeRoleKey];
      const nextModelId = selectedModelGroup
        ? resolveModelIdForEffort(selectedModelGroup, effort)
        : slot.modelId;
      return {
        ...prev,
        [activeRoleKey]: {
          ...slot,
          modelId: nextModelId,
          effort,
        },
      };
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
  const compactChain = `${tinySlotName(draft.lead, candidates)} → ${tinySlotName(draft.worker, candidates)} → ${tinySlotName(draft.verifier, candidates)}`;

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-(--em-surface) text-foreground"
      data-agent-team-panel="true"
    >
      {/* Sade Üst Başlık: Ajan Takımı + 3 Şablon (normal seçiciyle aynı çizgide) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <AgentTeamIcon size={14} className="shrink-0 text-foreground-muted" />
          <span className="truncate text-xs font-medium text-foreground">Ajan Takımı</span>
        </div>

        <div
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-(--em-surface-base) p-0.5"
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
                    ? 'h-6 cursor-pointer rounded-sm bg-(--em-surface-base-selected) px-2 text-xs font-medium text-foreground transition-colors'
                    : 'h-6 cursor-pointer rounded-sm px-2 text-xs text-foreground-muted transition-colors hover:text-foreground'
                }
              >
                {PRESET_SHORT_LABELS[preset.id] ?? preset.shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      {/* Ana 2 Sütun: Solda Sade Rol Listesi · Sağda Normal Model Seçici Tarzı Temiz Panel */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Sol Sütun: 4 Rol + Koruma & Ayarlar */}
        <div
          className="flex w-[13.5rem] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border p-1.5"
          role="tablist"
          aria-label="Takım rolleri"
        >
          {ROLE_META.map((meta) => {
            const isSelected = selectedSection === meta.key;
            const slot = draft[meta.key];
            const isScribeOff = meta.key === 'scribe' && !draft.enableScribeLoop;
            const isVerifierSameAsWorker =
              meta.key === 'verifier' && !economics.verifierIsIndependent;

            return (
              <button
                key={meta.key}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => selectSection(meta.key)}
                className={`group flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  isSelected
                    ? 'bg-(--em-surface-selected) text-foreground'
                    : 'bg-transparent text-foreground hover:bg-(--em-surface-hover)'
                } ${isScribeOff ? 'opacity-55' : ''}`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    className={`truncate text-[13px] leading-snug text-foreground ${
                      isSelected ? 'font-medium' : 'font-normal'
                    }`}
                  >
                    {meta.title}
                  </span>
                  {isVerifierSameAsWorker && (
                    <span title="İşçiyle aynı model seçili — bağımsız denetim için farklı model önerilir">
                      <AlertTriangle className="size-3 shrink-0 text-foreground-muted" />
                    </span>
                  )}
                  {meta.key === 'scribe' && (
                    <span className="shrink-0 text-[11px] text-foreground-passive">
                      {draft.enableScribeLoop ? 'Açık' : 'Kapalı'}
                    </span>
                  )}
                </div>

                <div className="flex min-w-0 items-center gap-1.5">
                  <AgentIcon
                    id={slot.providerId}
                    size={12}
                    className="shrink-0 rounded-xs opacity-85"
                  />
                  <span className="truncate text-[11px] text-foreground-muted">
                    {isScribeOff ? 'Devre dışı' : compactSlotSummary(slot, candidates)}
                  </span>
                </div>
              </button>
            );
          })}

          <div className="my-1 h-px bg-border" />

          <button
            type="button"
            role="tab"
            aria-selected={selectedSection === 'guardrails'}
            onClick={() => selectSection('guardrails')}
            className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors ${
              selectedSection === 'guardrails'
                ? 'bg-(--em-surface-selected) text-foreground'
                : 'text-foreground-muted hover:bg-(--em-surface-hover) hover:text-foreground'
            }`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <SlidersHorizontal className="size-3.5 shrink-0 text-foreground-muted" />
              <span className="truncate text-xs font-medium">Koruma & Ayarlar</span>
            </span>
            <span className="shrink-0 text-[11px] text-foreground-passive tabular-nums">
              {economics.sealedLeakCount}/8
            </span>
          </button>
        </div>

        {/* Sağ Sütun: Seçili Rolün Sağlayıcı + Gruplu Model + Düşünme Seçicisi (ya da Koruma Ayarları) */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {activeRoleKey && activeRoleMeta && activeSlot ? (
            <>
              {/* Rol açıklaması (tekrarsız tek satır) */}
              <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
                <p className="truncate text-[11px] text-foreground-muted">{activeRoleMeta.hint}</p>
                {activeRoleKey === 'scribe' && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draft.enableScribeLoop}
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        enableScribeLoop: !prev.enableScribeLoop,
                      }))
                    }
                    className={
                      draft.enableScribeLoop
                        ? 'h-5 shrink-0 cursor-pointer rounded-sm border border-border bg-(--em-surface-base-selected) px-2 text-[11px] font-medium text-foreground transition-colors'
                        : 'h-5 shrink-0 cursor-pointer rounded-sm border border-border bg-transparent px-2 text-[11px] text-foreground-muted transition-colors hover:text-foreground'
                    }
                  >
                    {draft.enableScribeLoop ? 'Yazman Açık' : 'Yazman Kapalı'}
                  </button>
                )}
              </div>

              {/* Sağlayıcı ikonları + sade çerçevesiz arama çubuğu */}
              <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
                <div
                  className="flex items-center gap-0.5 overflow-x-auto"
                  role="tablist"
                  aria-label="Rol için sağlayıcı seç"
                >
                  {candidates.map((agent) => {
                    const active = !modelSearch.trim() && browsedProviderId === agent.providerId;
                    return (
                      <button
                        key={agent.providerId}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        title={agent.name}
                        onClick={() => {
                          setBrowsedProviderId(agent.providerId);
                          setModelSearch('');
                        }}
                        className={`inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors ${
                          active
                            ? 'bg-(--em-surface-selected) text-foreground'
                            : 'bg-transparent text-foreground-muted opacity-65 hover:bg-(--em-surface-hover) hover:text-foreground hover:opacity-100'
                        }`}
                      >
                        <AgentIcon id={agent.providerId} size={14} className="rounded-xs" />
                      </button>
                    );
                  })}
                </div>

                <div className="h-4 w-px shrink-0 bg-border" />

                <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-foreground-muted">
                  <Search className="size-3.5 shrink-0" />
                  <input
                    type="text"
                    value={modelSearch}
                    onChange={(event) => setModelSearch(event.target.value)}
                    placeholder="Model ara..."
                    aria-label="Rol için model ara"
                    className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-foreground-passive"
                  />
                  {modelSearch && (
                    <button
                      type="button"
                      aria-label="Aramayı temizle"
                      onClick={() => setModelSearch('')}
                      className="cursor-pointer text-foreground-muted hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Temiz Gruplu Model Listesi (Normal seçiciyle birebir aynı sade satırlar) */}
              <div
                className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5"
                role="listbox"
                aria-label={`${activeRoleMeta.title} modelleri`}
              >
                {visibleModels.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs text-foreground-muted">
                    Eşleşen model bulunamadı
                  </div>
                ) : (
                  visibleModels.map((group) => {
                    const isPicked =
                      activeSlot.providerId === group.providerId &&
                      selectedModelGroup?.familyKey === group.familyKey;
                    const providerName =
                      candidates.find((c) => c.providerId === group.providerId)?.name ??
                      group.providerId;
                    return (
                      <button
                        key={group.familyKey}
                        type="button"
                        role="option"
                        aria-selected={isPicked}
                        onClick={() => selectModelForActiveRole(group)}
                        className={`flex min-h-[2.125rem] w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors ${
                          isPicked
                            ? 'bg-(--em-surface-selected) text-foreground'
                            : 'text-foreground hover:bg-(--em-surface-hover)'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <AgentIcon id={group.providerId} size={15} className="shrink-0 rounded-xs" />
                          <span className="truncate">{group.baseName}</span>
                          {modelSearch.trim() && (
                            <span className="shrink-0 text-[11px] text-foreground-muted">
                              {providerName}
                            </span>
                          )}
                        </span>
                        {isPicked && (
                          <Check
                            className="size-3.5 shrink-0 text-foreground-muted"
                            strokeWidth={2.25}
                          />
                        )}
                      </button>
                    );
                  })
                )}
              </div>

              {/* Alt Düşünme Seviyesi Şeridi — İzin kipi ile aynı sade segment tarzı */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-(--em-surface-base) px-3 py-2">
                <span className="text-xs text-foreground-muted">Düşünme</span>
                <div
                  className="inline-flex flex-wrap items-center gap-0.5 rounded-md border border-border bg-(--em-surface) p-0.5"
                  role="radiogroup"
                  aria-label="Rol düşünme seviyesi"
                >
                  {activeAvailableEfforts.map((level) => {
                    const picked = activeSlot.effort === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        role="radio"
                        aria-checked={picked}
                        onClick={() => selectEffortForActiveRole(level)}
                        className={
                          picked
                            ? 'h-6 cursor-pointer rounded-sm bg-(--em-surface-base-selected) px-2 text-xs font-medium text-foreground'
                            : 'h-6 cursor-pointer rounded-sm px-2 text-xs text-foreground-muted transition-colors hover:text-foreground'
                        }
                      >
                        {EFFORT_LABELS[level]}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            /* Koruma & Ayarlar Paneli (Sade tek renkli satırlar) */
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
                <span className="text-xs font-medium text-foreground">
                  Koruma duvarı ve kota kalkanı
                </span>
                <div className="flex items-center gap-1.5 text-xs text-foreground-muted">
                  <span>Paralel</span>
                  <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-(--em-surface-base) p-0.5">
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
                            ? 'h-5 cursor-pointer rounded-sm bg-(--em-surface-base-selected) px-1.5 text-xs font-medium text-foreground'
                            : 'h-5 cursor-pointer rounded-sm px-1.5 text-xs text-foreground-muted hover:text-foreground'
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
                <GuardSettingRow
                  icon={<Lock className="size-3.5 text-foreground-muted" />}
                  title="Koruma duvarı"
                  description=".env, gizli anahtar ve migration dosyaları onaysız birleşmez"
                  checked={draft.offLimitsWall}
                  onToggle={() =>
                    setDraft((prev) => ({ ...prev, offLimitsWall: !prev.offLimitsWall }))
                  }
                />
                <GuardSettingRow
                  icon={<FlaskConical className="size-3.5 text-foreground-muted" />}
                  title="Test geçmeden bitirme engeli"
                  description="Kanıt komutları ve müfettiş geçmeden görev kapanmaz"
                  checked={draft.enforceProofGate}
                  onToggle={() =>
                    setDraft((prev) => ({ ...prev, enforceProofGate: !prev.enforceProofGate }))
                  }
                />
                <GuardSettingRow
                  icon={<Sparkles className="size-3.5 text-foreground-muted" />}
                  title="4K+ önbellek kilidi"
                  description="Sabit proje kuralları en başta kilitlenir (-%95 giriş maliyeti)"
                  checked={draft.lockStablePrefix}
                  onToggle={() =>
                    setDraft((prev) => ({ ...prev, lockStablePrefix: !prev.lockStablePrefix }))
                  }
                />
                <GuardSettingRow
                  icon={<GitBranch className="size-3.5 text-foreground-muted" />}
                  title="İzole Git çalışma dalları"
                  description="Her paralel işçi kendi dalında çalışır, dosya çakışması olmaz"
                  checked={isolateWorktrees}
                  onToggle={() => setIsolateWorktrees((v) => !v)}
                />
                <GuardSettingRow
                  icon={<Crown className="size-3.5 text-foreground-muted" />}
                  title="Şef doğrudan kod yazmasın"
                  description="Pahalı şef sadece planlar ve karar verir, kodu işçiler yazar"
                  checked={draft.leadNoCodeEdit}
                  onToggle={() =>
                    setDraft((prev) => ({ ...prev, leadNoCodeEdit: !prev.leadNoCodeEdit }))
                  }
                />
                <GuardSettingRow
                  icon={<UserCheck className="size-3.5 text-foreground-muted" />}
                  title="Birleştirmede son söz bende"
                  description="Açık onayın olmadan ana dala commit veya push yapılmaz"
                  checked={draft.requireUserMergeApproval}
                  onToggle={() =>
                    setDraft((prev) => ({
                      ...prev,
                      requireUserMergeApproval: !prev.requireUserMergeApproval,
                    }))
                  }
                />
                <GuardSettingRow
                  icon={<Check className="size-3.5 text-foreground-muted" />}
                  title="İşçilere otomatik araç izni"
                  description="Paralel işçiler her dosya düzenlemesinde takılmadan ilerler"
                  checked={autoApproveWorkers}
                  onToggle={() => setAutoApproveWorkers((v) => !v)}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Alt Onay Çubuğu — Normal seçicinin Vazgeç / Tamam çubuğuyla birebir aynı */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-(--em-surface-base) px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {isActive && onExitTeamMode ? (
            <button
              type="button"
              disabled={submitting || isBusy}
              onClick={() => {
                void onExitTeamMode().then(() => onClose());
              }}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border bg-transparent px-2.5 text-xs text-foreground-muted transition-colors hover:bg-(--em-surface-hover) hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RotateCcw className="size-3" />
              Tekil moda dön
            </button>
          ) : (
            <span className="truncate text-xs text-foreground-muted" title={compactChain}>
              {candidates.length === 0 ? 'Kurulu yapay zeka bulunamadı' : compactChain}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-7 cursor-pointer rounded-md border border-border bg-transparent px-3 text-xs text-foreground transition-colors hover:bg-(--em-surface-hover)"
          >
            Vazgeç
          </button>
          <button
            type="button"
            disabled={submitting || isBusy || candidates.length === 0}
            onClick={() => void handleConfirm()}
            data-agent-team-activate="true"
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-(--primary-button-border) bg-(--primary-button-background) px-3.5 text-xs font-medium text-(--primary-button-foreground) transition-colors hover:bg-(--primary-button-background-hover) disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? 'Hazırlanıyor…' : isActive ? 'Güncelle' : 'Takımı Başlat'}
          </button>
        </div>
      </div>
    </div>
  );
}

function GuardSettingRow({
  icon,
  title,
  description,
  checked,
  onToggle,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onToggle}
      className="flex w-full cursor-pointer items-center justify-between gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-(--em-surface-hover)"
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground">{title}</div>
          <div className="text-[11px] leading-snug text-foreground-muted">{description}</div>
        </div>
      </div>
      <span
        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-foreground/80' : 'bg-foreground/15'
        }`}
      >
        <span
          className={`inline-block size-3 rounded-full shadow-xs transition-transform ${
            checked
              ? 'translate-x-3.5 bg-(--em-surface-base)'
              : 'translate-x-0.5 bg-foreground/60'
          }`}
        />
      </span>
    </button>
  );
}
