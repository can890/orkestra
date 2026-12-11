/**
 * Mobil Ajan Takımı (Engineering Blueprint) çekirdeği.
 * Masaüstü `orchestra-team-blueprint.ts` ve `orchestra.ts` sözleşmeleriyle birebir uyumludur;
 * çevrimdışı / eski masaüstü durumları için güvenli varsayılan katalog ve kalıcı tercihler sunar.
 */

export const TEAM_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type TeamEffortLevel = (typeof TEAM_EFFORT_LEVELS)[number];

export const TEAM_EFFORT_LABELS: Record<TeamEffortLevel, string> = {
  low: 'Düşük',
  medium: 'Orta',
  high: 'Yüksek',
  xhigh: 'Çok Yüksek',
  max: 'Maks',
};

export const TEAM_ROLE_KEYS = ['lead', 'worker', 'verifier', 'scribe'] as const;
export type TeamRoleKey = (typeof TEAM_ROLE_KEYS)[number];

export const TEAM_ROLE_LABELS: Record<TeamRoleKey, string> = {
  lead: 'Şef',
  worker: 'Çalışan',
  verifier: 'Doğrulayıcı',
  scribe: 'Kâtip',
};

export const TEAM_ROLE_DESCRIPTIONS: Record<TeamRoleKey, string> = {
  lead: 'Planlar, işi böler ve [done] kararını verir',
  worker: 'İzole görevlerde paralel kod yazar',
  verifier: 'Farklı modelle salt-okunur kalite denetimi yapar',
  scribe: 'Öğrenilen dersleri ve devir notlarını işler',
};

export const TEAM_PIPELINE_STAGES = ['planning', 'swarm', 'verifying', 'scribe', 'ready'] as const;
export type OrchestraTeamStage = (typeof TEAM_PIPELINE_STAGES)[number];

export const TEAM_STAGE_LABELS: Record<OrchestraTeamStage, string> = {
  planning: 'Planlama',
  swarm: 'Çalışanlar',
  verifying: 'Doğrulama',
  scribe: 'Kâtip',
  ready: 'Hazır',
};

export type OrchestraTeamWorkerRole = 'worker' | 'verifier' | 'scribe';
export type OrchestraWorkerStatus =
  | 'starting'
  | 'running'
  | 'awaiting-permission'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'lost';
export type OrchestraWorkerMergeStatus = 'pending' | 'merged' | 'conflict' | 'cleaned';
export type OrchestraBoardMessageKind = 'brief' | 'update' | 'question' | 'result';
export type OrchestraVerifierStatus = 'standby' | 'running' | 'accepted' | 'rejected';

export const DEFAULT_OFF_LIMITS_PATTERNS = [
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  'secrets/**',
  '**/secrets/**',
  'migrations/**',
  '**/migrations/**',
  'auth.json',
  'credentials.json',
  '**/id_rsa',
] as const;

export type TeamRoleSlot = {
  providerId: string;
  modelId: string;
  effort: TeamEffortLevel;
};

export type TeamBlueprint = {
  enabled: boolean;
  presetId: string;
  presetName: string;
  lead: TeamRoleSlot;
  worker: TeamRoleSlot;
  verifier: TeamRoleSlot;
  scribe: TeamRoleSlot;
  leadNoCodeEdit: boolean;
  maxFixRounds: number;
  enforceProofGate: boolean;
  offLimitsWall: boolean;
  offLimitsPatterns: string[];
  lockStablePrefix: boolean;
  enableScribeLoop: boolean;
  requireUserMergeApproval: boolean;
};

export type RemoteCatalogModel = {
  id: string;
  name: string;
  description?: string;
  intelligence?: number;
  speed?: number;
};

export type RemoteCatalogAgent = {
  id: string;
  name: string;
  installed: boolean;
  supportsAcp: boolean;
  models: RemoteCatalogModel[];
};

export type OrchestraWorkerAgentPayload = {
  providerId: string;
  name: string;
  models: RemoteCatalogModel[];
};

export type OrchestraSettingsPayload = {
  conductorProviderId: string;
  conductorModel: string | null;
  workers: OrchestraWorkerAgentPayload[];
  maxParallel: number;
  autoApproveWorkers: boolean;
  isolateWorktrees: boolean;
  routingNotes: string;
  teamBlueprint: TeamBlueprint;
};

export type OrchestraTeamStateView = {
  stage: OrchestraTeamStage;
  verifierStatus: OrchestraVerifierStatus;
  verifierFixRound: number;
  proofSummary: string | null;
  scribeStatus: 'standby' | 'running' | 'done';
  offLimitsViolations: number;
  estimatedSavingsPct: number;
};

export type OrchestraWorkerView = {
  workerId: string;
  providerId: string;
  agentName: string;
  model: string | null;
  modelName: string | null;
  title: string;
  role: string | null;
  teamRole: OrchestraTeamWorkerRole;
  effort: string | null;
  status: OrchestraWorkerStatus;
  createdAt: number;
  settledAt: number | null;
  branchName: string | null;
  mergeStatus: OrchestraWorkerMergeStatus | null;
  ownedPaths: string[];
  readOnly: boolean;
  offLimitsBlocked: string[];
  report: string | null;
  errorMessage: string | null;
};

export type OrchestraBoardMessageView = {
  id: string;
  author: string;
  to: string | null;
  kind: OrchestraBoardMessageKind;
  text: string;
  createdAt: number;
};

export type OrchestraSessionView = {
  conversationId: string;
  conductorProviderId: string;
  conductorModel: string | null;
  maxParallel: number;
  autoApproveWorkers: boolean;
  isolateWorktrees: boolean;
  blueprint: TeamBlueprint | null;
  teamState: OrchestraTeamStateView | null;
  workers: OrchestraWorkerView[];
  board: OrchestraBoardMessageView[];
};

export type TeamPresetId = 'gemini-4-trinity' | 'cross-provider-elite' | 'eco-turbo';

type RolePreference = {
  providerId: string;
  modelIds: readonly string[];
  effort: TeamEffortLevel;
};

export type TeamPresetMeta = {
  id: TeamPresetId;
  name: string;
  shortLabel: string;
  tagline: string;
  badge: string;
  preferredRoles: Record<TeamRoleKey, readonly RolePreference[]>;
};

export const TEAM_PRESETS: readonly TeamPresetMeta[] = [
  {
    id: 'gemini-4-trinity',
    name: 'Gemini 4 Üçlü Takım',
    shortLabel: 'Gemini 4 Üçlü Takım · -%45 kota',
    tagline: 'Neon planlar, Hydrogen yarı fiyata paralel kodlar, Carbon salt-okunur doğrular.',
    badge: '-%45 kota · Önerilen',
    preferredRoles: {
      lead: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-neon-high', 'gemini-4-argon-high'],
          effort: 'high',
        },
        { providerId: 'claude', modelIds: ['claude-opus-5-5', 'claude-sonnet-5-5'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.2-sol', 'gpt-6.1-terra'], effort: 'high' },
      ],
      worker: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium', 'gemini-3.8-flash-high'],
          effort: 'high',
        },
        { providerId: 'claude', modelIds: ['claude-sonnet-5-5', 'claude-haiku-5-5'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.1-terra', 'gpt-6-luna'], effort: 'high' },
        { providerId: 'glm', modelIds: ['glm-5.3'], effort: 'high' },
        { providerId: 'kimi', modelIds: ['kimi-code/k3.1-pro', 'kimi-code/k3'], effort: 'high' },
      ],
      verifier: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-carbon-high', 'gemini-4-carbon-medium'],
          effort: 'high',
        },
        { providerId: 'codex', modelIds: ['gpt-6.2-sol'], effort: 'high' },
        { providerId: 'claude', modelIds: ['claude-opus-5-5', 'claude-sonnet-5-5'], effort: 'high' },
      ],
      scribe: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-hydrogen-low', 'gemini-3.8-flash-low', 'gemini-4-hydrogen-medium'],
          effort: 'low',
        },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5'], effort: 'low' },
        { providerId: 'codex', modelIds: ['gpt-6-luna'], effort: 'low' },
        { providerId: 'glm', modelIds: ['glm-5.3-flash'], effort: 'low' },
      ],
    },
  },
  {
    id: 'cross-provider-elite',
    name: 'Karma Süper Takım',
    shortLabel: 'Karma Süper Takım · Çapraz denetim',
    tagline: 'Farklı yapay zeka aileleri birbirini denetler; sıfır kör nokta ve çapraz kalite.',
    badge: 'Çapraz denetim',
    preferredRoles: {
      lead: [
        { providerId: 'claude', modelIds: ['claude-opus-5-5', 'claude-sonnet-5-5'], effort: 'high' },
        { providerId: 'antigravity', modelIds: ['gemini-4-neon-high'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.2-sol'], effort: 'high' },
      ],
      worker: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium'],
          effort: 'high',
        },
        { providerId: 'claude', modelIds: ['claude-sonnet-5-5'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.1-terra', 'gpt-6-luna'], effort: 'high' },
        { providerId: 'kimi', modelIds: ['kimi-code/k3.1-pro', 'kimi-code/k3'], effort: 'high' },
      ],
      verifier: [
        { providerId: 'codex', modelIds: ['gpt-6.2-sol'], effort: 'high' },
        { providerId: 'antigravity', modelIds: ['gemini-4-carbon-high'], effort: 'high' },
        { providerId: 'claude', modelIds: ['claude-opus-5-5'], effort: 'high' },
      ],
      scribe: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-hydrogen-low', 'gemini-3.8-flash-low'],
          effort: 'low',
        },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5'], effort: 'low' },
        { providerId: 'codex', modelIds: ['gpt-6-luna'], effort: 'low' },
      ],
    },
  },
  {
    id: 'eco-turbo',
    name: 'Ekonomik Turbo',
    shortLabel: 'Ekonomik Turbo · -%65 kota · 2× hız',
    tagline: 'Günlük işler ve hızlı özellik geliştirme için en yüksek kota tasarrufu ve hız.',
    badge: '-%65 kota · 2× hız',
    preferredRoles: {
      lead: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-neon-high', 'gemini-4-neon-medium'],
          effort: 'high',
        },
        { providerId: 'claude', modelIds: ['claude-sonnet-5-5'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.1-terra', 'gpt-6.2-sol'], effort: 'high' },
      ],
      worker: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'],
          effort: 'medium',
        },
        { providerId: 'glm', modelIds: ['glm-5.3', 'glm-5.3-flash'], effort: 'medium' },
        { providerId: 'codex', modelIds: ['gpt-6-luna', 'gpt-6.1-terra'], effort: 'medium' },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5', 'claude-sonnet-5-5'], effort: 'medium' },
      ],
      verifier: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-carbon-high'],
          effort: 'medium',
        },
        { providerId: 'claude', modelIds: ['claude-sonnet-5-5'], effort: 'medium' },
        { providerId: 'codex', modelIds: ['gpt-6.1-terra', 'gpt-6.2-sol'], effort: 'medium' },
      ],
      scribe: [
        {
          providerId: 'antigravity',
          modelIds: ['gemini-4-hydrogen-low', 'gemini-3.8-flash-low'],
          effort: 'low',
        },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5'], effort: 'low' },
        { providerId: 'codex', modelIds: ['gpt-6-luna'], effort: 'low' },
        { providerId: 'glm', modelIds: ['glm-5.3-flash'], effort: 'low' },
      ],
    },
  },
];

/** `agents.listRemoteCatalog` yokken arayüzün tam çalışması için varsayılan katalog. */
export const DEFAULT_REMOTE_CATALOG: readonly RemoteCatalogAgent[] = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    installed: true,
    supportsAcp: true,
    models: [
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', intelligence: 92, speed: 78 },
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', intelligence: 88, speed: 86 },
      { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', intelligence: 84, speed: 92 },
      { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', intelligence: 80, speed: 95 },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', intelligence: 74, speed: 98 },
      { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', intelligence: 96, speed: 68 },
      { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', intelligence: 92, speed: 76 },
      { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)', intelligence: 78, speed: 96 },
      { id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)', intelligence: 72, speed: 99 },
    ],
  },
  {
    id: 'claude',
    name: 'Claude',
    installed: true,
    supportsAcp: true,
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', intelligence: 96, speed: 66 },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', intelligence: 90, speed: 84 },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', intelligence: 78, speed: 96 },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    installed: true,
    supportsAcp: true,
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', intelligence: 96, speed: 68 },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', intelligence: 89, speed: 86 },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna', intelligence: 80, speed: 95 },
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    installed: true,
    supportsAcp: true,
    models: [
      { id: 'kimi-code/k3.1-pro', name: 'Kimi K3.1 Pro', intelligence: 86, speed: 85 },
      { id: 'kimi-code/k3', name: 'Kimi K3', intelligence: 82, speed: 90 },
    ],
  },
  {
    id: 'glm',
    name: 'GLM',
    installed: true,
    supportsAcp: true,
    models: [
      { id: 'glm-5.3', name: 'GLM 5.3', intelligence: 84, speed: 88 },
      { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', intelligence: 76, speed: 96 },
    ],
  },
];

export const AGENT_TEAM_PREFS_STORAGE_KEY = 'sovra:mobile:agent-team:v1';

export type AgentTeamPreferences = {
  presetId: string;
  blueprint: TeamBlueprint;
  maxParallel: number;
  isolateWorktrees: boolean;
  autoApproveWorkers: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function nonEmptyStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Aynı model ailesinin düşünme kademelerini tek ailede toplar (ör. gemini-4-neon-high -> gemini-4-neon). */
export function baseModelFamily(modelId: string): string {
  return modelId
    .toLowerCase()
    .replace(/-(low|medium|high|xhigh|max|ultra|persistent)$/i, '')
    .trim();
}

function effectiveCatalog(catalogAgents: readonly RemoteCatalogAgent[]): RemoteCatalogAgent[] {
  const usable = catalogAgents.filter((a) => a.installed && a.supportsAcp);
  if (usable.length > 0) return usable;
  if (catalogAgents.length > 0) return [...catalogAgents];
  return [...DEFAULT_REMOTE_CATALOG];
}

function findMatchingModel(
  agent: RemoteCatalogAgent,
  preferredModelIds: readonly string[]
): RemoteCatalogModel | null {
  for (const target of preferredModelIds) {
    const exact = agent.models.find((m) => m.id === target);
    if (exact) return exact;
    const partial = agent.models.find((m) => m.id.toLowerCase().includes(target.toLowerCase()));
    if (partial) return partial;
  }
  return null;
}

function pickRoleSlot(
  preferences: readonly RolePreference[],
  candidates: readonly RemoteCatalogAgent[],
  defaultEffort: TeamEffortLevel,
  roleKey: TeamRoleKey,
  avoid?: TeamRoleSlot | null
): TeamRoleSlot {
  for (const avoidMatch of [true, false]) {
    for (const pref of preferences) {
      const agent = candidates.find((c) => c.id === pref.providerId);
      if (!agent) continue;
      const model = findMatchingModel(agent, pref.modelIds);
      if (!model) continue;
      if (
        avoidMatch &&
        avoid &&
        agent.id === avoid.providerId &&
        baseModelFamily(model.id) === baseModelFamily(avoid.modelId)
      ) {
        continue;
      }
      return {
        providerId: agent.id,
        modelId: model.id,
        effort: pref.effort,
      };
    }
  }

  for (const agent of candidates) {
    const first = agent.models[0];
    if (!first) continue;
    if (
      avoid &&
      agent.id === avoid.providerId &&
      baseModelFamily(first.id) === baseModelFamily(avoid.modelId) &&
      candidates.length > 1
    ) {
      continue;
    }
    return {
      providerId: agent.id,
      modelId: first.id,
      effort: defaultEffort,
    };
  }

  const fallbackAgent = candidates[0];
  if (fallbackAgent) {
    return {
      providerId: fallbackAgent.id,
      modelId: fallbackAgent.models[0]?.id ?? '__default__',
      effort: defaultEffort,
    };
  }

  return {
    providerId: 'antigravity',
    modelId:
      roleKey === 'scribe'
        ? 'gemini-4-hydrogen-low'
        : roleKey === 'worker'
          ? 'gemini-4-hydrogen-high'
          : roleKey === 'verifier'
            ? 'gemini-4-carbon-high'
            : 'gemini-4-neon-high',
    effort: defaultEffort,
  };
}

/** Seçilen ön ayarı kurulu ajan kataloğuna göre çözer. */
export function buildTeamBlueprintFromPreset(
  presetId: string,
  catalogAgents: readonly RemoteCatalogAgent[]
): TeamBlueprint {
  const candidates = effectiveCatalog(catalogAgents);
  const preset = TEAM_PRESETS.find((item) => item.id === presetId) ?? TEAM_PRESETS[0]!;
  const lead = pickRoleSlot(preset.preferredRoles.lead, candidates, 'high', 'lead');
  const worker = pickRoleSlot(preset.preferredRoles.worker, candidates, 'high', 'worker');
  const verifier = pickRoleSlot(
    preset.preferredRoles.verifier,
    candidates,
    'high',
    'verifier',
    worker
  );
  const scribe = pickRoleSlot(preset.preferredRoles.scribe, candidates, 'low', 'scribe');

  return {
    enabled: true,
    presetId: preset.id,
    presetName: preset.name,
    lead,
    worker,
    verifier,
    scribe,
    leadNoCodeEdit: true,
    maxFixRounds: 2,
    enforceProofGate: true,
    offLimitsWall: true,
    offLimitsPatterns: [...DEFAULT_OFF_LIMITS_PATTERNS],
    lockStablePrefix: true,
    enableScribeLoop: true,
    requireUserMergeApproval: true,
  };
}

const FAST_CHEAP_RE = /(hydrogen|flash|haiku|luna|terra|mini|lite|glm-5\.3|sonnet)/i;
const EXPENSIVE_TIER_RE = /(carbon|opus|fable|mythos|gpt-6-pro|neon)/i;

/** Blueprint yapılandırmasının tahmini kota tasarrufu yüzdesini hesaplar. */
export function estimateBlueprintSavingsPct(blueprint: TeamBlueprint): number {
  const highCapActive =
    blueprint.lead.effort !== 'xhigh' &&
    blueprint.lead.effort !== 'max' &&
    blueprint.worker.effort !== 'xhigh' &&
    blueprint.worker.effort !== 'max' &&
    !/(xhigh|max|ultra|persistent)$/i.test(blueprint.lead.modelId) &&
    !/(xhigh|max|ultra|persistent)$/i.test(blueprint.worker.modelId);
  const workerIsCheaperTier =
    FAST_CHEAP_RE.test(blueprint.worker.modelId) ||
    (EXPENSIVE_TIER_RE.test(blueprint.lead.modelId) &&
      baseModelFamily(blueprint.worker.modelId) !== baseModelFamily(blueprint.lead.modelId));

  let savings = 0;
  if (highCapActive) savings += 24;
  if (workerIsCheaperTier) savings += 18;
  if (blueprint.worker.effort === 'medium' || blueprint.worker.effort === 'low') savings += 8;
  if (blueprint.lockStablePrefix) savings += 10;
  if (blueprint.leadNoCodeEdit) savings += 5;
  return Math.min(72, Math.max(15, savings));
}

/**
 * Masaüstü `orchestraSettingsSchema` ile birebir uyumlu kayıt yükü üretir.
 * Şef ve tüm rollerde seçili sağlayıcıların işçi listesinde en az bir modelle yer almasını garanti eder.
 */
export function buildOrchestraSettings(
  blueprint: TeamBlueprint,
  catalogAgents: readonly RemoteCatalogAgent[],
  options: {
    maxParallel?: number;
    isolateWorktrees?: boolean;
    autoApproveWorkers?: boolean;
    routingNotes?: string;
  } = {}
): OrchestraSettingsPayload {
  const catalog = effectiveCatalog(catalogAgents);
  const byId = new Map<string, RemoteCatalogAgent>();
  for (const agent of catalog) {
    byId.set(agent.id, agent);
  }

  const workersMap = new Map<string, OrchestraWorkerAgentPayload>();
  const addProvider = (providerId: string, modelId?: string) => {
    if (!providerId) return;
    const fromCatalog =
      byId.get(providerId) ?? DEFAULT_REMOTE_CATALOG.find((a) => a.id === providerId);
    const existing = workersMap.get(providerId);
    const models = existing
      ? [...existing.models]
      : (fromCatalog?.models ?? []).map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.description ? { description: m.description } : {}),
          ...(m.intelligence !== undefined ? { intelligence: m.intelligence } : {}),
          ...(m.speed !== undefined ? { speed: m.speed } : {}),
        }));
    if (modelId && modelId !== '__default__' && !models.some((m) => m.id === modelId)) {
      models.unshift({ id: modelId, name: modelId });
    }
    workersMap.set(providerId, {
      providerId,
      name: fromCatalog?.name ?? providerId,
      models,
    });
  };

  for (const agent of catalog) {
    addProvider(agent.id);
  }
  addProvider(blueprint.lead.providerId, blueprint.lead.modelId);
  addProvider(blueprint.worker.providerId, blueprint.worker.modelId);
  addProvider(blueprint.verifier.providerId, blueprint.verifier.modelId);
  addProvider(blueprint.scribe.providerId, blueprint.scribe.modelId);

  const maxParallel = Math.max(1, Math.min(4, Math.round(options.maxParallel ?? 3)));
  const conductorModel =
    blueprint.lead.modelId && blueprint.lead.modelId !== '__default__'
      ? blueprint.lead.modelId
      : null;

  return {
    conductorProviderId: blueprint.lead.providerId,
    conductorModel,
    workers: [...workersMap.values()],
    maxParallel,
    autoApproveWorkers: options.autoApproveWorkers ?? true,
    isolateWorktrees: options.isolateWorktrees ?? true,
    routingNotes: options.routingNotes ?? '',
    teamBlueprint: {
      ...blueprint,
      enabled: true,
      offLimitsPatterns:
        blueprint.offLimitsPatterns.length > 0
          ? [...blueprint.offLimitsPatterns]
          : [...DEFAULT_OFF_LIMITS_PATTERNS],
    },
  };
}

function isEffortLevel(value: unknown): value is TeamEffortLevel {
  return typeof value === 'string' && (TEAM_EFFORT_LEVELS as readonly string[]).includes(value);
}

function parseRoleSlot(raw: unknown, fallback: TeamRoleSlot): TeamRoleSlot {
  if (!isRecord(raw)) return fallback;
  const providerId = nonEmptyStr(raw['providerId']) ?? fallback.providerId;
  const modelId = nonEmptyStr(raw['modelId']) ?? fallback.modelId;
  const effort = isEffortLevel(raw['effort']) ? raw['effort'] : fallback.effort;
  return { providerId, modelId, effort };
}

export function parseTeamBlueprint(
  raw: unknown,
  fallback?: TeamBlueprint
): TeamBlueprint | null {
  if (!isRecord(raw)) return null;
  const base = fallback ?? buildTeamBlueprintFromPreset(str(raw['presetId'], 'gemini-4-trinity'), []);
  const patterns = arr(raw['offLimitsPatterns']).filter(
    (p): p is string => typeof p === 'string' && p.trim() !== ''
  );
  return {
    enabled: raw['enabled'] !== false,
    presetId: nonEmptyStr(raw['presetId']) ?? base.presetId,
    presetName: nonEmptyStr(raw['presetName']) ?? base.presetName,
    lead: parseRoleSlot(raw['lead'], base.lead),
    worker: parseRoleSlot(raw['worker'], base.worker),
    verifier: parseRoleSlot(raw['verifier'], base.verifier),
    scribe: parseRoleSlot(raw['scribe'], base.scribe),
    leadNoCodeEdit: raw['leadNoCodeEdit'] !== false,
    maxFixRounds: Math.max(1, Math.min(4, Math.round(num(raw['maxFixRounds']) ?? base.maxFixRounds))),
    enforceProofGate: raw['enforceProofGate'] !== false,
    offLimitsWall: raw['offLimitsWall'] !== false,
    offLimitsPatterns: patterns.length > 0 ? patterns : [...DEFAULT_OFF_LIMITS_PATTERNS],
    lockStablePrefix: raw['lockStablePrefix'] !== false,
    enableScribeLoop: raw['enableScribeLoop'] !== false,
    requireUserMergeApproval: raw['requireUserMergeApproval'] !== false,
  };
}

export function loadAgentTeamPreferences(
  catalogAgents: readonly RemoteCatalogAgent[]
): AgentTeamPreferences {
  const fallbackBlueprint = buildTeamBlueprintFromPreset('gemini-4-trinity', catalogAgents);
  const defaults: AgentTeamPreferences = {
    presetId: fallbackBlueprint.presetId,
    blueprint: fallbackBlueprint,
    maxParallel: 3,
    isolateWorktrees: true,
    autoApproveWorkers: true,
  };
  try {
    const raw = localStorage.getItem(AGENT_TEAM_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return defaults;
    const presetId = nonEmptyStr(parsed['presetId']) ?? defaults.presetId;
    const presetFallback = buildTeamBlueprintFromPreset(presetId, catalogAgents);
    const blueprint = parseTeamBlueprint(parsed['blueprint'], presetFallback) ?? presetFallback;
    const maxParallel = Math.max(
      1,
      Math.min(4, Math.round(num(parsed['maxParallel']) ?? defaults.maxParallel))
    );
    return {
      presetId,
      blueprint,
      maxParallel,
      isolateWorktrees: parsed['isolateWorktrees'] !== false,
      autoApproveWorkers: parsed['autoApproveWorkers'] !== false,
    };
  } catch {
    return defaults;
  }
}

export function saveAgentTeamPreferences(prefs: AgentTeamPreferences): void {
  try {
    localStorage.setItem(AGENT_TEAM_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Depo yazılamıyorsa yalnız bu oturumda kalır.
  }
}

// --- Uzak yanıt eşleyicileri ------------------------------------------------------------------

export function mapRemoteAgentCatalog(data: unknown): RemoteCatalogAgent[] {
  const items = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data['agents'])
      ? data['agents']
      : [];
  const out: RemoteCatalogAgent[] = [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const id = nonEmptyStr(raw['id']) ?? nonEmptyStr(raw['providerId']);
    if (!id) continue;
    const models: RemoteCatalogModel[] = [];
    for (const m of arr(raw['models'])) {
      if (!isRecord(m)) continue;
      const modelId = nonEmptyStr(m['id']);
      if (!modelId) continue;
      const description = nonEmptyStr(m['description']) ?? undefined;
      const intelligence = num(m['intelligence']) ?? undefined;
      const speed = num(m['speed']) ?? undefined;
      models.push({
        id: modelId,
        name: nonEmptyStr(m['name']) ?? modelId,
        ...(description ? { description } : {}),
        ...(intelligence !== undefined ? { intelligence } : {}),
        ...(speed !== undefined ? { speed } : {}),
      });
    }
    out.push({
      id,
      name: nonEmptyStr(raw['name']) ?? id,
      installed: raw['installed'] !== false,
      supportsAcp: raw['supportsAcp'] !== false,
      models,
    });
  }
  return out;
}

const VALID_STAGES = new Set<string>(TEAM_PIPELINE_STAGES);
const VALID_VERIFIER_STATUSES = new Set<string>(['standby', 'running', 'accepted', 'rejected']);
const VALID_WORKER_STATUSES = new Set<string>([
  'starting',
  'running',
  'awaiting-permission',
  'done',
  'error',
  'cancelled',
  'lost',
]);
const VALID_MERGE_STATUSES = new Set<string>(['pending', 'merged', 'conflict', 'cleaned']);
const VALID_BOARD_KINDS = new Set<string>(['brief', 'update', 'question', 'result']);

export function mapOrchestraTeamState(raw: unknown): OrchestraTeamStateView | null {
  if (!isRecord(raw)) return null;
  const stage = VALID_STAGES.has(str(raw['stage']))
    ? (raw['stage'] as OrchestraTeamStage)
    : 'planning';
  const verifierStatus = VALID_VERIFIER_STATUSES.has(str(raw['verifierStatus']))
    ? (raw['verifierStatus'] as OrchestraVerifierStatus)
    : 'standby';
  const scribeRaw = str(raw['scribeStatus']);
  const scribeStatus =
    scribeRaw === 'running' || scribeRaw === 'done' ? scribeRaw : ('standby' as const);
  return {
    stage,
    verifierStatus,
    verifierFixRound: Math.max(0, Math.round(num(raw['verifierFixRound']) ?? 0)),
    proofSummary: nonEmptyStr(raw['proofSummary']),
    scribeStatus,
    offLimitsViolations: Math.max(0, Math.round(num(raw['offLimitsViolations']) ?? 0)),
    estimatedSavingsPct: Math.max(0, Math.min(95, Math.round(num(raw['estimatedSavingsPct']) ?? 45))),
  };
}

export function mapOrchestraBoardMessage(raw: unknown): OrchestraBoardMessageView | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyStr(raw['id']);
  const text = nonEmptyStr(raw['text']);
  if (!id || !text) return null;
  const kindRaw = str(raw['kind']);
  return {
    id,
    author: nonEmptyStr(raw['author']) ?? 'Üye',
    to: nonEmptyStr(raw['to']),
    kind: VALID_BOARD_KINDS.has(kindRaw) ? (kindRaw as OrchestraBoardMessageKind) : 'update',
    text,
    createdAt: num(raw['createdAt']) ?? 0,
  };
}

export function mapOrchestraBoard(data: unknown): OrchestraBoardMessageView[] {
  return arr(data)
    .map(mapOrchestraBoardMessage)
    .filter((item): item is OrchestraBoardMessageView => item !== null)
    .sort((a, b) => a.createdAt - b.createdAt);
}

function mapOrchestraWorker(raw: unknown): OrchestraWorkerView | null {
  if (!isRecord(raw)) return null;
  const workerId = nonEmptyStr(raw['workerId']);
  if (!workerId) return null;
  const statusRaw = str(raw['status']);
  const status: OrchestraWorkerStatus = VALID_WORKER_STATUSES.has(statusRaw)
    ? (statusRaw as OrchestraWorkerStatus)
    : 'running';
  const mergeRaw = str(raw['mergeStatus']);
  const mergeStatus: OrchestraWorkerMergeStatus | null = VALID_MERGE_STATUSES.has(mergeRaw)
    ? (mergeRaw as OrchestraWorkerMergeStatus)
    : null;
  const teamRoleRaw = str(raw['teamRole']);
  const teamRole: OrchestraTeamWorkerRole =
    teamRoleRaw === 'verifier' || teamRoleRaw === 'scribe' ? teamRoleRaw : 'worker';
  return {
    workerId,
    providerId: nonEmptyStr(raw['providerId']) ?? 'antigravity',
    agentName: nonEmptyStr(raw['agentName']) ?? str(raw['providerId'], 'Ajan'),
    model: nonEmptyStr(raw['model']),
    modelName: nonEmptyStr(raw['modelName']),
    title: nonEmptyStr(raw['title']) ?? 'İşçi',
    role: nonEmptyStr(raw['role']),
    teamRole,
    effort: nonEmptyStr(raw['effort']),
    status,
    createdAt: num(raw['createdAt']) ?? 0,
    settledAt: num(raw['settledAt']),
    branchName: nonEmptyStr(raw['branchName']),
    mergeStatus,
    ownedPaths: arr(raw['ownedPaths']).filter((p): p is string => typeof p === 'string' && p !== ''),
    readOnly: raw['readOnly'] === true,
    offLimitsBlocked: arr(raw['offLimitsBlocked']).filter(
      (p): p is string => typeof p === 'string' && p !== ''
    ),
    report: nonEmptyStr(raw['report']),
    errorMessage: nonEmptyStr(raw['errorMessage']),
  };
}

export function mapOrchestraSession(data: unknown): OrchestraSessionView | null {
  if (!isRecord(data)) return null;
  const conversationId = nonEmptyStr(data['conversationId']);
  if (!conversationId) return null;
  const settings = isRecord(data['settings']) ? data['settings'] : {};
  const blueprint = parseTeamBlueprint(settings['teamBlueprint']);
  const teamState = mapOrchestraTeamState(data['teamState']);
  const workers = arr(data['workers'])
    .map(mapOrchestraWorker)
    .filter((w): w is OrchestraWorkerView => w !== null);
  const board = mapOrchestraBoard(data['board']);
  return {
    conversationId,
    conductorProviderId: nonEmptyStr(settings['conductorProviderId']) ?? blueprint?.lead.providerId ?? 'antigravity',
    conductorModel: nonEmptyStr(settings['conductorModel']),
    maxParallel: Math.max(1, Math.round(num(settings['maxParallel']) ?? 3)),
    autoApproveWorkers: settings['autoApproveWorkers'] !== false,
    isolateWorktrees: settings['isolateWorktrees'] !== false,
    blueprint,
    teamState,
    workers,
    board,
  };
}

export function stageLabel(stage: OrchestraTeamStage): string {
  return TEAM_STAGE_LABELS[stage] ?? 'Planlama';
}

export function roleLabel(role: TeamRoleKey | OrchestraTeamWorkerRole): string {
  return TEAM_ROLE_LABELS[role] ?? 'Çalışan';
}

export function workerStatusLabel(status: OrchestraWorkerStatus): string {
  switch (status) {
    case 'starting':
      return 'Başlıyor';
    case 'running':
      return 'Çalışıyor';
    case 'awaiting-permission':
      return 'Onay bekliyor';
    case 'done':
      return 'Tamamlandı';
    case 'error':
      return 'Hata';
    case 'cancelled':
      return 'Durduruldu';
    case 'lost':
      return 'Bağlantı koptu';
  }
}

export function verifierStatusLabel(status: OrchestraVerifierStatus): string {
  switch (status) {
    case 'standby':
      return 'Beklemede';
    case 'running':
      return 'Doğruluyor';
    case 'accepted':
      return 'Onaylandı';
    case 'rejected':
      return 'Düzeltme istedi';
  }
}

export function isWorkerActive(status: OrchestraWorkerStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'awaiting-permission';
}
