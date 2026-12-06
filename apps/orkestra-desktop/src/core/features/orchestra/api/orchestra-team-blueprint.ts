import { z } from 'zod';
import {
  capAntigravityModelEffort,
  recommendOrchestraModel,
  usableOrchestraModels,
  type OrchestraDifficulty,
  type OrchestraModelInput,
} from './orchestra-models';

/**
 * Ajan Takımı (Engineering Blueprint) şeması, ön ayarları, güvenlik duvarı eşleştiricisi ve
 * kota/tasarruf analiz motoru. Hem tarayıcı (UI) hem ana süreç (Orkestra servisi) tarafından
 * ortaklaşa kullanılır; Node veya DOM bağımlılığı içermez.
 */

export const TEAM_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type TeamEffortLevel = (typeof TEAM_EFFORT_LEVELS)[number];

export const TEAM_ROLE_KINDS = ['worker', 'verifier', 'scribe'] as const;
export type OrchestraTeamWorkerRole = (typeof TEAM_ROLE_KINDS)[number];

export const TEAM_PIPELINE_STAGES = [
  'planning',
  'swarm',
  'verifying',
  'scribe',
  'ready',
] as const;
export type OrchestraTeamStage = (typeof TEAM_PIPELINE_STAGES)[number];

export const orchestraTeamRoleSlotSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  /** Varsayılan şablonlar High/Low ile kota korur; kullanıcı tüm efor kademelerini seçebilir. */
  effort: z.enum(TEAM_EFFORT_LEVELS).default('high'),
});
export type OrchestraTeamRoleSlot = z.infer<typeof orchestraTeamRoleSlotSchema>;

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

export const orchestraTeamBlueprintSchema = z.object({
  enabled: z.boolean(),
  presetId: z.string().min(1).max(64),
  presetName: z.string().min(1).max(120),
  /** 01 · Şef (Coordinator): Planlar, işi böler, [done] kararını verir — kod yazmaz. */
  lead: orchestraTeamRoleSlotSchema,
  /** 02 · Paralel İşçiler (Workers): Yarı maliyetli hızlı katman, izole klasör sahipliğiyle çalışır. */
  worker: orchestraTeamRoleSlotSchema,
  /** 03 · Bağımsız Doğrulayıcı (Verifier): Farklı model, salt-okunur, sıfır önyargı. */
  verifier: orchestraTeamRoleSlotSchema,
  /** 04 · Yazman (Scribe): En ucuz model, dersleri team/lessons.md ve HANDOFF.md'ye işler. */
  scribe: orchestraTeamRoleSlotSchema,
  /** Şef doğrudan kod düzenlemesi yapamasın (yalnızca plan + yönlendirme + karar). */
  leadNoCodeEdit: z.boolean().default(true),
  /** Doğrulayıcı reddederse izin verilen en fazla düzeltme turu (varsayılan 2). */
  maxFixRounds: z.number().int().min(1).max(4).default(2),
  /** Kanıt komutları (test/tip/lint) geçmeden [done] kabul edilmesin (no_done_while_red). */
  enforceProofGate: z.boolean().default(true),
  /** .env, secrets/, migrations/ ve canlı dağıtım koruma duvarı. */
  offLimitsWall: z.boolean().default(true),
  /** Koruma duvarı dosya kalıpları; boşsa varsayılan güvenli liste kullanılır. */
  offLimitsPatterns: z.array(z.string().min(1).max(160)).max(24).optional(),
  /** Sabit 4K+ önbellek öneki sırası (AGENTS.md -> team/lessons.md -> görev). */
  lockStablePrefix: z.boolean().default(true),
  /** Kapanışta yazman öğrenme döngüsünü çalıştır (team/lessons.md + HANDOFF.md). */
  enableScribeLoop: z.boolean().default(true),
  /** Ana dala birleştirme / commit / push her zaman kullanıcı onayına kalsın. */
  requireUserMergeApproval: z.boolean().default(true),
});
export type OrchestraTeamBlueprint = z.infer<typeof orchestraTeamBlueprintSchema>;

export const orchestraTeamStateSchema = z.object({
  stage: z.enum(TEAM_PIPELINE_STAGES).default('planning'),
  verifierStatus: z.enum(['standby', 'running', 'accepted', 'rejected']).default('standby'),
  verifierFixRound: z.number().int().min(0).default(0),
  proofSummary: z.string().max(400).nullable().default(null),
  scribeStatus: z.enum(['standby', 'running', 'done']).default('standby'),
  offLimitsViolations: z.number().int().min(0).default(0),
  estimatedSavingsPct: z.number().int().min(0).max(95).default(45),
});
export type OrchestraTeamState = z.infer<typeof orchestraTeamStateSchema>;

export function createInitialTeamState(blueprint: OrchestraTeamBlueprint): OrchestraTeamState {
  const economics = analyzeBlueprintEconomics(blueprint);
  return {
    stage: 'planning',
    verifierStatus: 'standby',
    verifierFixRound: 0,
    proofSummary: null,
    scribeStatus: 'standby',
    offLimitsViolations: 0,
    estimatedSavingsPct: economics.estimatedSavingsPct,
  };
}

export interface TeamCandidateAgent {
  providerId: string;
  name: string;
  models: OrchestraModelInput[];
}

export interface TeamBlueprintPresetMeta {
  id: 'gemini-4-trinity' | 'cross-provider-elite' | 'eco-turbo';
  name: string;
  shortLabel: string;
  tagline: string;
  badge: string;
  preferredRoles: {
    lead: ReadonlyArray<{ providerId: string; modelIds: readonly string[]; effort: TeamEffortLevel }>;
    worker: ReadonlyArray<{ providerId: string; modelIds: readonly string[]; effort: TeamEffortLevel }>;
    verifier: ReadonlyArray<{ providerId: string; modelIds: readonly string[]; effort: TeamEffortLevel }>;
    scribe: ReadonlyArray<{ providerId: string; modelIds: readonly string[]; effort: TeamEffortLevel }>;
  };
}

export const TEAM_BLUEPRINT_PRESETS: readonly TeamBlueprintPresetMeta[] = [
  {
    id: 'gemini-4-trinity',
    name: 'Gemini 4 Üçlü Takım',
    shortLabel: 'Gemini 4 Blueprint',
    tagline: 'Neon planlar, Hydrogen yarı fiyata paralel kodlar, Carbon salt-okunur doğrular.',
    badge: '-%45 kota · Önerilen',
    preferredRoles: {
      lead: [
        { providerId: 'antigravity', modelIds: ['gemini-4-neon-high', 'gemini-4-argon-high'], effort: 'high' },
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
        { providerId: 'antigravity', modelIds: ['gemini-4-carbon-high', 'gemini-4-carbon-medium'], effort: 'high' },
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
    shortLabel: 'Karma Takım',
    tagline: 'Farklı yapay zeka aileleri birbirini denetler; sıfır kör nokta ve çapraz kalite.',
    badge: 'Çapraz denetim',
    preferredRoles: {
      lead: [
        { providerId: 'claude', modelIds: ['claude-opus-5-5', 'claude-sonnet-5-5'], effort: 'high' },
        { providerId: 'antigravity', modelIds: ['gemini-4-neon-high'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.2-sol'], effort: 'high' },
      ],
      worker: [
        { providerId: 'antigravity', modelIds: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium'], effort: 'high' },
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
        { providerId: 'antigravity', modelIds: ['gemini-4-hydrogen-low', 'gemini-3.8-flash-low'], effort: 'low' },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5'], effort: 'low' },
        { providerId: 'codex', modelIds: ['gpt-6-luna'], effort: 'low' },
      ],
    },
  },
  {
    id: 'eco-turbo',
    name: 'Ekonomik Turbo',
    shortLabel: 'Ekonomik',
    tagline: 'Günlük işler ve hızlı özellik geliştirme için en yüksek kota tasarrufu ve hız.',
    badge: '-%65 kota · 2× hız',
    preferredRoles: {
      lead: [
        { providerId: 'antigravity', modelIds: ['gemini-4-neon-high', 'gemini-4-neon-medium'], effort: 'high' },
        { providerId: 'claude', modelIds: ['claude-sonnet-5-5'], effort: 'high' },
        { providerId: 'codex', modelIds: ['gpt-6.1-terra', 'gpt-6.2-sol'], effort: 'high' },
      ],
      worker: [
        { providerId: 'antigravity', modelIds: ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'], effort: 'medium' },
        { providerId: 'glm', modelIds: ['glm-5.3', 'glm-5.3-flash'], effort: 'medium' },
        { providerId: 'codex', modelIds: ['gpt-6-luna', 'gpt-6.1-terra'], effort: 'medium' },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5', 'claude-sonnet-5-5'], effort: 'medium' },
      ],
      verifier: [
        { providerId: 'antigravity', modelIds: ['gemini-4-neon-medium', 'gemini-4-carbon-medium', 'gemini-4-carbon-high'], effort: 'medium' },
        { providerId: 'claude', modelIds: ['claude-sonnet-5-5'], effort: 'medium' },
        { providerId: 'codex', modelIds: ['gpt-6.1-terra', 'gpt-6.2-sol'], effort: 'medium' },
      ],
      scribe: [
        { providerId: 'antigravity', modelIds: ['gemini-4-hydrogen-low', 'gemini-3.8-flash-low'], effort: 'low' },
        { providerId: 'claude', modelIds: ['claude-haiku-5-5'], effort: 'low' },
        { providerId: 'codex', modelIds: ['gpt-6-luna'], effort: 'low' },
        { providerId: 'glm', modelIds: ['glm-5.3-flash'], effort: 'low' },
      ],
    },
  },
];

function capSlotModel(providerId: string, modelId: string): string {
  return providerId === 'antigravity' ? capAntigravityModelEffort(modelId) : modelId;
}

function findMatchingModel(
  candidate: TeamCandidateAgent,
  preferredModelIds: readonly string[]
): OrchestraModelInput | null {
  const usable = usableOrchestraModels(candidate.providerId, candidate.models);
  for (const target of preferredModelIds) {
    const exact = usable.find((m) => m.id === target);
    if (exact) return exact;
    const partial = usable.find((m) => m.id.toLowerCase().includes(target.toLowerCase()));
    if (partial) return partial;
  }
  return null;
}

function pickRoleSlot(
  preferences: ReadonlyArray<{
    providerId: string;
    modelIds: readonly string[];
    effort: TeamEffortLevel;
  }>,
  candidates: readonly TeamCandidateAgent[],
  fallbackDifficulty: OrchestraDifficulty,
  defaultEffort: TeamEffortLevel,
  avoid?: { providerId: string; modelId: string } | null
): OrchestraTeamRoleSlot {
  // 1. Önce tercih listesinden tam eşleşeni ve mümkünse `avoid` dışındakini seç.
  for (const avoidMatch of [true, false]) {
    for (const pref of preferences) {
      const candidate = candidates.find((c) => c.providerId === pref.providerId);
      if (!candidate) continue;
      const model = findMatchingModel(candidate, pref.modelIds);
      if (!model) continue;
      const cappedId = capSlotModel(candidate.providerId, model.id);
      if (
        avoidMatch &&
        avoid &&
        candidate.providerId === avoid.providerId &&
        baseModelFamily(cappedId) === baseModelFamily(avoid.modelId)
      ) {
        continue;
      }
      return {
        providerId: candidate.providerId,
        modelId: cappedId,
        effort: pref.effort,
      };
    }
  }

  // 2. Tercih listesi kurulu ajanlarda yoksa kurulu ajanlardan zorluğa uygun önerileni seç.
  for (const candidate of candidates) {
    const rec = recommendOrchestraModel(candidate.providerId, candidate.models, fallbackDifficulty);
    if (rec) {
      const cappedId = capSlotModel(candidate.providerId, rec.id);
      if (
        avoid &&
        candidate.providerId === avoid.providerId &&
        baseModelFamily(cappedId) === baseModelFamily(avoid.modelId) &&
        candidates.length > 1
      ) {
        continue;
      }
      return {
        providerId: candidate.providerId,
        modelId: cappedId,
        effort: defaultEffort,
      };
    }
  }

  // 3. Son çare: ilk kurulu ajan (veya Antigravity varsayılanı).
  const first = candidates[0];
  if (first) {
    const firstUsable = usableOrchestraModels(first.providerId, first.models)[0];
    return {
      providerId: first.providerId,
      modelId: firstUsable ? capSlotModel(first.providerId, firstUsable.id) : '__default__',
      effort: defaultEffort,
    };
  }

  return {
    providerId: 'antigravity',
    modelId:
      fallbackDifficulty === 'trivial'
        ? 'gemini-4-hydrogen-low'
        : fallbackDifficulty === 'standard'
          ? 'gemini-4-hydrogen-high'
          : fallbackDifficulty === 'critical'
            ? 'gemini-4-carbon-high'
            : 'gemini-4-neon-high',
    effort: defaultEffort,
  };
}

/** Aynı model ailesinin farklı düşünme kademelerini tek ailede toplar (ör. gemini-4-neon-* -> gemini-4-neon). */
export function baseModelFamily(modelId: string): string {
  return modelId
    .toLowerCase()
    .replace(/-(low|medium|high|xhigh|max|ultra)$/i, '')
    .trim();
}

/** Seçilen ön ayarı bilgisayarda kurulu ajan ve modellere göre akıllıca çözer. */
export function resolveTeamBlueprintPreset(
  presetId: string,
  candidates: readonly TeamCandidateAgent[]
): OrchestraTeamBlueprint {
  const preset =
    TEAM_BLUEPRINT_PRESETS.find((item) => item.id === presetId) ?? TEAM_BLUEPRINT_PRESETS[0]!;
  const lead = pickRoleSlot(preset.preferredRoles.lead, candidates, 'hard', 'high');
  const worker = pickRoleSlot(preset.preferredRoles.worker, candidates, 'standard', 'high');
  const verifier = pickRoleSlot(
    preset.preferredRoles.verifier,
    candidates,
    'critical',
    'high',
    worker
  );
  const scribe = pickRoleSlot(preset.preferredRoles.scribe, candidates, 'trivial', 'low');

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

/** Kayıtlı bir blueprint ayarını kurulu ajanlara karşı doğrular; silinmiş/kaldırılmış ajanı onarır. */
export function sanitizeTeamBlueprint(
  raw: OrchestraTeamBlueprint,
  candidates: readonly TeamCandidateAgent[]
): OrchestraTeamBlueprint {
  if (candidates.length === 0) return raw;
  const fallback = resolveTeamBlueprintPreset(raw.presetId, candidates);

  const validateSlot = (
    slot: OrchestraTeamRoleSlot,
    fallbackSlot: OrchestraTeamRoleSlot
  ): OrchestraTeamRoleSlot => {
    const provider = candidates.find((c) => c.providerId === slot.providerId);
    if (!provider) return fallbackSlot;
    if (provider.models.length === 0) {
      return slot;
    }
    const usable = usableOrchestraModels(provider.providerId, provider.models);
    const exact = usable.find((m) => m.id === slot.modelId);
    if (exact) {
      return { ...slot, modelId: exact.id };
    }
    const cappedId = capSlotModel(slot.providerId, slot.modelId);
    const matched = usable.find((m) => m.id === cappedId);
    if (matched) {
      return { ...slot, modelId: matched.id };
    }
    const sameProviderFallback =
      fallbackSlot.providerId === provider.providerId
        ? fallbackSlot
        : {
            providerId: provider.providerId,
            modelId: usable[0]?.id ?? slot.modelId,
            effort: slot.effort,
          };
    return sameProviderFallback;
  };

  return {
    ...raw,
    lead: validateSlot(raw.lead, fallback.lead),
    worker: validateSlot(raw.worker, fallback.worker),
    verifier: validateSlot(raw.verifier, fallback.verifier),
    scribe: validateSlot(raw.scribe, fallback.scribe),
  };
}

export interface BlueprintEconomics {
  estimatedSavingsPct: number;
  verifierIsIndependent: boolean;
  workerIsCheaperTier: boolean;
  highCapActive: boolean;
  sealedLeakCount: number;
  totalLeakCount: 8;
  leaks: ReadonlyArray<{ id: string; label: string; sealed: boolean; note: string }>;
}

const FAST_CHEAP_RE = /(hydrogen|flash|haiku|luna|terra|mini|lite|glm-5\.3|sonnet)/i;
const EXPENSIVE_TIER_RE = /(carbon|opus|fable|mythos|gpt-6-pro|neon)/i;

/** Blueprint yapılandırmasının tahmini kota tasarrufu ve 8 sızıntı kilidi durumunu hesaplar. */
export function analyzeBlueprintEconomics(blueprint: OrchestraTeamBlueprint): BlueprintEconomics {
  const highCapActive =
    blueprint.lead.effort !== 'xhigh' &&
    blueprint.lead.effort !== 'max' &&
    blueprint.worker.effort !== 'xhigh' &&
    blueprint.worker.effort !== 'max' &&
    !/(xhigh|max|ultra)$/i.test(blueprint.lead.modelId) &&
    !/(xhigh|max|ultra)$/i.test(blueprint.worker.modelId);
  const workerIsCheaperTier =
    FAST_CHEAP_RE.test(blueprint.worker.modelId) ||
    (EXPENSIVE_TIER_RE.test(blueprint.lead.modelId) &&
      baseModelFamily(blueprint.worker.modelId) !== baseModelFamily(blueprint.lead.modelId));
  const verifierIsIndependent =
    blueprint.verifier.providerId !== blueprint.worker.providerId ||
    baseModelFamily(blueprint.verifier.modelId) !== baseModelFamily(blueprint.worker.modelId);

  let savings = 0;
  if (highCapActive) savings += 24;
  if (workerIsCheaperTier) savings += 18;
  if (blueprint.worker.effort === 'medium' || blueprint.worker.effort === 'low') savings += 8;
  if (blueprint.lockStablePrefix) savings += 10;
  if (blueprint.leadNoCodeEdit) savings += 5;
  const estimatedSavingsPct = Math.min(72, Math.max(15, savings));

  const leaks = [
    {
      id: 'high-not-xhigh',
      label: 'High tavanı (XHigh kapalı)',
      sealed: highCapActive,
      note: '-%42 düşünme maliyeti, 2× hız',
    },
    {
      id: 'worker-discount',
      label: 'Hızlı işçi katmanı',
      sealed: workerIsCheaperTier,
      note: 'Paralel işler yarı maliyetli modelde',
    },
    {
      id: 'independent-verifier',
      label: 'Bağımsız doğrulayıcı',
      sealed: verifierIsIndependent,
      note: 'Farklı model · sıfır kör nokta',
    },
    {
      id: 'split-only-swarm',
      label: 'Bölünebilir paralel kuralı',
      sealed: blueprint.leadNoCodeEdit,
      note: 'Gereksiz 4-5× işçi yakımını önler',
    },
    {
      id: 'locked-prefix',
      label: 'Sabit 4K+ önbellek öneki',
      sealed: blueprint.lockStablePrefix,
      note: 'Tekrarlı bağlamda -%95 giriş tasarrufu',
    },
    {
      id: 'scribe-handoff',
      label: 'Dersler & HANDOFF döngüsü',
      sealed: blueprint.enableScribeLoop,
      note: 'Aynı hata iki kez kota yakmaz',
    },
    {
      id: 'proof-gate',
      label: 'Kırmızıyken bitirme engeli',
      sealed: blueprint.enforceProofGate,
      note: 'Test/derleme geçmeden [done] yok',
    },
    {
      id: 'off-limits-wall',
      label: 'Koruma duvarı & insan onayı',
      sealed: blueprint.offLimitsWall && blueprint.requireUserMergeApproval,
      note: '.env/gizli koruma · son söz sende',
    },
  ] as const;

  const sealedLeakCount = leaks.filter((item) => item.sealed).length;
  return {
    estimatedSavingsPct,
    verifierIsIndependent,
    workerIsCheaperTier,
    highCapActive,
    sealedLeakCount,
    totalLeakCount: 8,
    leaks,
  };
}

// ── Güvenlik Duvarı & Dosya Sahipliği Eşleştiricileri ──────────────────────────

function normalizeRelPath(input: string): string {
  return input
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern);
  let regex = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

/** Verilen göreli dosya yolunun bir glob/yol kalıbıyla eşleşip eşleşmediğini denetler. */
export function matchesPathGlob(filePath: string, pattern: string): boolean {
  const rel = normalizeRelPath(filePath);
  const pat = normalizeRelPath(pattern);
  if (!rel || !pat) return false;
  if (rel.toLowerCase() === pat.toLowerCase()) return true;
  if (pat.endsWith('/') && rel.toLowerCase().startsWith(pat.toLowerCase())) return true;
  // Basit dosya adı kalıbı (ör. ".env", ".env.*") alt dizinlerde de yakalansın.
  if (!pat.includes('/')) {
    const basename = rel.split('/').pop() ?? rel;
    if (globToRegExp(pat).test(basename)) return true;
  }
  return globToRegExp(pat).test(rel);
}

/** Verilen yol listesinden koruma duvarını (off-limits) ihlal edenleri döndürür. */
export function findOffLimitsMatches(
  paths: readonly string[],
  customPatterns?: readonly string[]
): string[] {
  const patterns =
    customPatterns && customPatterns.length > 0 ? customPatterns : DEFAULT_OFF_LIMITS_PATTERNS;
  const blocked: string[] = [];
  for (const candidate of paths) {
    const rel = normalizeRelPath(candidate);
    if (!rel) continue;
    if (patterns.some((pat) => matchesPathGlob(rel, pat))) {
      blocked.push(rel);
    }
  }
  return [...new Set(blocked)];
}

function staticPrefixOfGlob(pattern: string): string {
  const norm = normalizeRelPath(pattern);
  const wildcardIdx = norm.search(/[*?]/);
  if (wildcardIdx === -1) return norm;
  return norm.slice(0, wildcardIdx).replace(/\/+$/, '');
}

/**
 * İki aktif işçinin sahiplendiği dosya/klasör kalıplarının çakışıp çakışmadığını tespit eder.
 * Çakışan ilk kalıp çiftini döndürür; çakışma yoksa null.
 */
export function findPathOwnershipOverlap(
  pathsA: readonly string[],
  pathsB: readonly string[]
): { left: string; right: string } | null {
  for (const rawA of pathsA) {
    const a = normalizeRelPath(rawA);
    if (!a) continue;
    const prefixA = staticPrefixOfGlob(a);
    for (const rawB of pathsB) {
      const b = normalizeRelPath(rawB);
      if (!b) continue;
      const prefixB = staticPrefixOfGlob(b);
      if (
        a.toLowerCase() === b.toLowerCase() ||
        matchesPathGlob(a, b) ||
        matchesPathGlob(b, a) ||
        !prefixA ||
        !prefixB
      ) {
        return { left: a, right: b };
      }
      const aLow = prefixA.toLowerCase();
      const bLow = prefixB.toLowerCase();
      if (aLow === bLow || aLow.startsWith(`${bLow}/`) || bLow.startsWith(`${aLow}/`)) {
        return { left: a, right: b };
      }
    }
  }
  return null;
}

/** İşçi rolü metninden veya açık team_role parametresinden blueprint rolünü çözümler. */
export function resolveTeamWorkerRole(
  explicitTeamRole: unknown,
  freeformRole: string | null | undefined
): OrchestraTeamWorkerRole {
  if (explicitTeamRole === 'verifier' || explicitTeamRole === 'scribe' || explicitTeamRole === 'worker') {
    return explicitTeamRole;
  }
  const label = (freeformRole ?? '').trim().toLowerCase();
  if (/(?:verif|review|audit|qa\b|check|denet|müfettiş|doğrula)/.test(label)) return 'verifier';
  if (/(?:scribe|learn|lesson|handoff|yazman|sekreter)/.test(label)) return 'scribe';
  return 'worker';
}

/** Doğrulayıcı rapor metninden ACCEPT / REJECT kararını ve test özetini ayrıştırır. */
export function parseVerifierReport(report: string | null | undefined): {
  verdict: 'accepted' | 'rejected' | null;
  proofSummary: string | null;
} {
  if (!report) return { verdict: null, proofSummary: null };
  const verdictMatch = report.match(/VERDICT\s*:\s*(ACCEPT|REJECT)/i);
  const verdict = verdictMatch
    ? verdictMatch[1]!.toUpperCase() === 'ACCEPT'
      ? ('accepted' as const)
      : ('rejected' as const)
    : null;
  const passMatch = report.match(
    /(\d+\s*\/\s*\d+\s*(?:tests?|test|geçti|pass(?:ed)?)(?:\s+(?:pass(?:ed)?|geçti))?)/i
  );
  const proofSummary = passMatch ? passMatch[1]!.replace(/\s+/g, ' ').trim() : null;
  return { verdict, proofSummary };
}
