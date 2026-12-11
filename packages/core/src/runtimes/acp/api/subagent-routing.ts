/**
 * Akıllı ve limit farkındalıklı çapraz-sağlayıcı alt ajan yönlendirmesi.
 *
 * Karar mantığı tek bir saf JS kaynağıdır (`SUBAGENT_ROUTING_SOURCE`): yerleşik
 * `orkestra-subagents` MCP köprüsü bu kaynağı kendi betiğine gömer, masaüstü ana süreci
 * ve testler ise aynı kaynağı `createSubagentRouter()` ile değerlendirir. Böylece önizleme,
 * testler ve gerçek yönlendirme birebir aynı kodu çalıştırır.
 *
 * Mimari sentez:
 * - ClawRouter yaklaşımı: <1 ms yerel çok-boyutlu görev zorluk sınıflandırıcı + sert kısıt filtresi + sıralı yedek zinciri.
 * - Oh My OpenCode yaklaşımı: kademe bazlı çapraz-sağlayıcı aday zinciri + 429/limit anında otomatik yedekleme (failover).
 * - Oh My ClaudeCode / OpenCode Subagent Router yaklaşımı: kullanıcı özel model istemedikçe ana ajanın kendi modeline
 *   kilitlenmeden görev zorluğuna göre en üstün bir altı (execution) veya en üst (judgment) son-nesil modeli seçme.
 *
 * Ayar kapalıyken masaüstü anlık görüntü dosyasını siler; köprü dosyayı bulamayınca ebeveyn
 * modeli devralma davranışını birebir korur.
 */

export type HeadroomState = 'ok' | 'low' | 'exhausted' | 'unknown';

/** Sağlayıcının tek bir aktif kota penceresi (model-kapsamlı ayrım için). */
export type ProviderHeadroomWindow = {
  label: string;
  /** Kalan yüzde (0–100). */
  remainingPercent: number;
  /** Pencerenin yenileneceği an (ISO). */
  resetsAt: string | null;
};

/** Masaüstünün bir sağlayıcı için yazdığı ham ölçüm (bağlayıcı pencere + opsiyonel tüm pencereler). */
export type ProviderHeadroomSample = {
  /** Kalan yüzde (0–100); ölçüm yoksa null. */
  remainingPercent: number | null;
  windowLabel: string | null;
  /** Pencerenin yenileneceği an (ISO). */
  resetsAt: string | null;
  /** Ölçüm anı (ISO). */
  measuredAt: string | null;
  /** Sağlayıcının tüm aktif pencereleri; varsa adayın modeline uyan pencereler ayrı değerlendirilir. */
  windows?: ProviderHeadroomWindow[];
  /** Oturum kapalı / erişilemez / tükenmiş durumu varsa sağlayıcı doğrudan elenir. */
  unavailableReason?: 'auth-required' | 'unavailable' | 'exhausted' | null;
};

export type ProviderHeadroom = {
  state: HeadroomState;
  remainingPercent: number | null;
  windowLabel: string | null;
  resetsAt: string | null;
};

export type RoutingCandidate = {
  provider: string;
  model: string;
  effort?: string;
  enabled: boolean;
};

export type RoutingTier = {
  /** Kararlı kimlik; sıra = hafiften en üste (context → execution → judgment). */
  id: string;
  label: string;
  enabled: boolean;
  candidates: RoutingCandidate[];
};

export type SubagentRoutingPolicy = {
  /** Kalan yüzde bu eşiğin altındaysa havuz "low" sayılır ve kullanılmaz (varsayılan %3). */
  thresholdPercent: number;
  /** "Ebeveynin kendi kıt modelini, açıkça istenmedikçe alt ajan olarak başlatma." */
  avoidParentScarceModels: boolean;
  /** Kıt sayılan model kalıpları (`*` joker). */
  scarceModels: string[];
  /** Görev zorluğuna göre otomatik katman (en üstün bir altı / en üst / hızlı keşif) seçimi. */
  autoClassifyTasks?: boolean;
  /** Çalışma anında 429/limit/oturum hatasında sıradaki sağlıklı adaya otomatik geçiş. */
  runtimeFailover?: boolean;
  /** Kullanıcı istemeden gerçekten hız/verimlilik kazandıracaksa ana ajanın yalnız kendi model ve eforuyla otonom alt ajan açmasına izin ver. */
  allowAutonomousSelfDelegation?: boolean;
  tiers: RoutingTier[];
};

export type SubagentRoutingSnapshot = {
  version: 1;
  enabled: boolean;
  writtenAt: number;
  policy: SubagentRoutingPolicy;
  headroom: Record<string, ProviderHeadroomSample>;
};

export type RouteRequest = {
  /** Çağıranın açıkça verdiği ya da modelden çıkarılan sağlayıcı. */
  provider?: string;
  model?: string;
  effort?: string;
  /** Çağıranın istediği katman kimliği (isteğe bağlı). */
  tier?: string;
  /** Çağıran bir model adı verdi mi. */
  explicitModel: boolean;
  /** Görev metni (otomatik zorluk sınıflandırması için). */
  prompt?: string;
  /** Kısa rol/başlık adı (otomatik zorluk sınıflandırması için). */
  role?: string;
};

export type ProviderCooldown = {
  /** Devre kesici bitiş zamanı (epoch ms). */
  until: number;
  reason?: string;
};

export type RouteInput = {
  request: RouteRequest;
  parent: { provider?: string; model?: string };
  policy: SubagentRoutingPolicy;
  headroom: Record<string, ProviderHeadroomSample>;
  now: number;
  /** Bundan eski ölçüm boşluk kanıtı sayılmaz (varsayılan 45 dk). */
  staleAfterMs?: number;
  /** Kurulu olmayan sağlayıcılar (false) aday olamaz; bilinmeyen kurulu sayılır. */
  installed?: Record<string, boolean>;
  /** Sağlayıcıların canlı model slug listeleri (dinamik son-nesil yükseltme ve eski model filtresi). */
  catalogs?: Record<string, readonly string[]>;
  /** Çalışma anı 429/limit/auth hatası sonrası geçici soğumaya alınmış sağlayıcılar. */
  cooldowns?: Record<string, ProviderCooldown>;
};

export type RouteAction = 'keep' | 'reroute' | 'pick' | 'no-alternative';

export type RouteCandidateChoice = {
  provider: string;
  model: string;
  effort: string | null;
  tier: string;
  headroom: ProviderHeadroom;
};

export type RouteDecision = {
  action: RouteAction;
  provider: string | null;
  model: string | null;
  effort: string | null;
  tier: string | null;
  requested: { provider: string | null; model: string | null };
  /** Çağıran ajana dönen tek cümlelik açıklama; değişiklik yoksa null. */
  note: string | null;
  headroom: ProviderHeadroom | null;
  /** Otomatik zorluk sınıflandırması uygulandıysa seçilen katman kimliği. */
  classifiedTier?: string | null;
  /** Otomatik zorluk sınıflandırmasının kısa gerekçesi. */
  classificationReason?: string | null;
  /** Çalışma anı failover için sıralı sağlıklı yedek aday zinciri. */
  fallbacks?: RouteCandidateChoice[];
};

export type TaskClassification = {
  tier: string | null;
  score: number;
  reason: string | null;
};

export type SubagentModelsAnnotation = {
  providers: Record<string, ProviderHeadroom>;
  recommended: Record<
    string,
    { provider: string; model: string; effort: string | null; headroom: ProviderHeadroom } | null
  >;
  thresholdPercent: number;
};

export type SubagentRouter = {
  classifyHeadroom(
    sample: ProviderHeadroomSample | undefined,
    thresholdPercent: number,
    now: number,
    staleAfterMs?: number,
    model?: string,
    provider?: string
  ): ProviderHeadroom;
  decideSubagentRoute(input: RouteInput): RouteDecision;
  annotateSubagentModels(input: Omit<RouteInput, 'request'>): SubagentModelsAnnotation;
  isScarceModel(model: string, patterns: readonly string[]): boolean;
  classifyTaskTier(
    prompt: string | undefined,
    role: string | undefined,
    tiers: readonly RoutingTier[]
  ): TaskClassification;
  resolveLatestModelInCatalog(
    provider: string,
    model: string,
    catalog: readonly string[] | undefined
  ): string;
  isLegacyModel(provider: string, model: string, catalog?: readonly string[]): boolean;
};

/** Gömülebilir, bağımlılıksız JS (köprü betiğinin içine aynen yazılır). */
export const SUBAGENT_ROUTING_SOURCE = String.raw`
const SUBAGENT_ROUTING_STALE_MS = 45 * 60 * 1000;
const SUBAGENT_COMFORTABLE_HEADROOM_PERCENT = 15;

const ROUTING_SCOPED_CLAUDE_FAMILIES = ['sonnet', 'opus', 'haiku', 'fable', 'mythos'];
const ROUTING_EXCLUDED_UPGRADE_SLUGS = new Set([
  'claude-opus-5-6',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-mythos-5-2',
  'claude-mythos-5-1',
  'kimi-code/k3.1-pro-highspeed',
  'kimi-code/kimi-for-coding-highspeed',
]);

function routingTimeOf(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function routingWindowAppliesToModel(provider, windowLabel, model) {
  if (!windowLabel || !model) return true;
  const label = String(windowLabel).trim().toLowerCase();
  const normalizedModel = String(model).trim().toLowerCase();
  if (!label || !normalizedModel) return true;
  const sepIdx = label.indexOf('·');
  if (sepIdx === -1) return true;
  const prefix = label.slice(0, sepIdx).trim();

  if (provider === 'antigravity') {
    if (prefix.includes('claude')) return normalizedModel.includes('claude');
    if (prefix.includes('gemini')) return normalizedModel.includes('gemini');
    if (prefix.includes('gpt') || prefix.includes('oss')) return normalizedModel.includes('gpt');
    return true;
  }

  if (provider === 'claude' || !provider) {
    const family = ROUTING_SCOPED_CLAUDE_FAMILIES.find((name) => prefix.includes(name));
    if (!family) return true;
    return normalizedModel.includes(family);
  }

  if (provider === 'codex') {
    if (prefix === 'codex' || prefix === 'global' || prefix === 'account') return true;
    if (prefix.includes('astra')) return normalizedModel.includes('astra');
    if (prefix.includes('sol')) return normalizedModel.includes('sol');
    if (prefix.includes('terra')) return normalizedModel.includes('terra');
    if (prefix.includes('luna')) return normalizedModel.includes('luna');
    if (prefix.includes('spark')) return normalizedModel.includes('spark');
    return true;
  }

  return true;
}

function classifyHeadroom(sample, thresholdPercent, now, staleAfterMs, model, provider) {
  const empty = { state: 'unknown', remainingPercent: null, windowLabel: null, resetsAt: null };
  if (!sample) return empty;
  if (
    sample.unavailableReason === 'auth-required' ||
    sample.unavailableReason === 'unavailable' ||
    sample.unavailableReason === 'exhausted'
  ) {
    return {
      state: 'exhausted',
      remainingPercent: 0,
      windowLabel: sample.windowLabel || sample.unavailableReason,
      resetsAt: sample.resetsAt || null,
    };
  }

  let effectiveRemaining = sample.remainingPercent;
  let effectiveLabel = sample.windowLabel || null;
  let effectiveResetsAt = sample.resetsAt || null;

  if (Array.isArray(sample.windows) && sample.windows.length > 0 && model) {
    const matching = sample.windows.filter((w) => {
      if (!w || typeof w.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent)) {
        return false;
      }
      const reset = routingTimeOf(w.resetsAt);
      if (reset !== null && reset <= now) return false;
      return routingWindowAppliesToModel(provider, w.label, model);
    });
    if (matching.length > 0) {
      let worst = matching[0];
      for (let i = 1; i < matching.length; i += 1) {
        if (matching[i].remainingPercent < worst.remainingPercent) worst = matching[i];
      }
      effectiveRemaining = worst.remainingPercent;
      effectiveLabel = worst.label || null;
      effectiveResetsAt = worst.resetsAt || null;
    } else {
      const anyActive = sample.windows.some((w) => {
        const reset = routingTimeOf(w && w.resetsAt);
        return reset === null || reset > now;
      });
      if (!anyActive) return empty;
    }
  }

  if (typeof effectiveRemaining !== 'number' || !Number.isFinite(effectiveRemaining)) {
    return empty;
  }
  const reset = routingTimeOf(effectiveResetsAt);
  // Yenilenmiş pencere artık geçerli değildir.
  if (reset !== null && reset <= now) return empty;
  const remaining = Math.max(0, Math.min(100, effectiveRemaining));
  const base = {
    remainingPercent: Math.round(remaining * 10) / 10,
    windowLabel: effectiveLabel,
    resetsAt: effectiveResetsAt,
  };
  const measured = routingTimeOf(sample.measuredAt);
  const staleMs = typeof staleAfterMs === 'number' ? staleAfterMs : SUBAGENT_ROUTING_STALE_MS;
  const stale = measured === null || measured > now + 60000 || now - measured > staleMs;
  // Pencere içinde kullanım yalnızca artar: eski bir ölçüm bile doluluğu kanıtlar, boşluğu değil.
  if (remaining <= 1) return Object.assign({ state: 'exhausted' }, base);
  if (remaining < thresholdPercent) return Object.assign({ state: 'low' }, base);
  if (stale) return Object.assign({ state: 'unknown' }, base);
  return Object.assign({ state: 'ok' }, base);
}

function routingGlob(pattern) {
  const escaped = String(pattern)
    .trim()
    .toLowerCase()
    .replace(/[.+?^$()|[\]{}\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$');
}

function isScarceModel(model, patterns) {
  const value = String(model || '').trim().toLowerCase();
  if (!value) return false;
  return (patterns || []).some((pattern) => String(pattern || '').trim() && routingGlob(pattern).test(value));
}

function routingBaseModel(model) {
  return String(model || '')
    .trim()
    .toLowerCase()
    .replace(/-(low|medium|high|xhigh|max|ultra|persistent)$/, '');
}

function routingEffortSuffix(model) {
  const match = /-(low|medium|high|xhigh|max|ultra|persistent)$/i.exec(String(model || '').trim());
  return match ? match[1].toLowerCase() : null;
}

function routingSameModel(a, b) {
  if (!a || !b) return false;
  return routingBaseModel(a) === routingBaseModel(b);
}

function routingParseVersionParts(versionStr) {
  return String(versionStr || '')
    .split(/[.-]/)
    .map((part) => Number(part))
    .filter((n) => Number.isFinite(n));
}

function routingCompareVersions(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/**
 * Bir model slug'ını aile + sürüm + efor bileşenlerine ayırır.
 * Örn: gpt-5.6-sol → { family: 'gpt-sol', version: [5, 6] }
 *      gpt-6.2-sol → { family: 'gpt-sol', version: [6, 2] }
 *      claude-opus-4-8 → { family: 'claude-opus', version: [4, 8] }
 *      gemini-4-neon-high → { family: 'gemini-neon', version: [4], suffix: 'high' }
 */
function routingParseModelFamily(provider, slug) {
  const raw = String(slug || '').trim().toLowerCase();
  if (!raw) return null;
  const suffix = routingEffortSuffix(raw);
  const base = routingBaseModel(raw);

  // Codex / OpenAI: gpt-<ver>-<line> (ör. gpt-6.3-astra, gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6-luna)
  let m = /^gpt-(\d+(?:\.\d+)?)-([a-z][a-z0-9-]*)$/.exec(base);
  if (m) {
    return { family: 'gpt-' + m[2], version: routingParseVersionParts(m[1]), suffix };
  }

  // Claude: claude-<line>-<ver> (ör. claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5, claude-fable-5-2)
  m = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+(?:[.-]\d+)?)$/.exec(base);
  if (m) {
    return { family: 'claude-' + m[1], version: routingParseVersionParts(m[2]), suffix };
  }

  // Gemini: gemini-<ver>-<line> (ör. gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, gemini-3.8-flash)
  m = /^gemini-(\d+(?:\.\d+)?)-([a-z][a-z0-9-]*)$/.exec(base);
  if (m) {
    const line = m[2].replace(/-preview$/, '');
    return { family: 'gemini-' + line, version: routingParseVersionParts(m[1]), suffix };
  }

  // Grok: grok-<ver>[-variant] (ör. grok-4.7, grok-4.7-build-fast)
  m = /^grok-(\d+(?:\.\d+)?)(?:-(.+))?$/.exec(base);
  if (m) {
    return { family: 'grok' + (m[2] ? '-' + m[2] : ''), version: routingParseVersionParts(m[1]), suffix };
  }

  // Kimi: kimi-code/k<ver>[-variant] (ör. kimi-code/k3.1-pro, kimi-code/k3)
  m = /^kimi-code\/k(\d+(?:\.\d+)?)(?:-(.+))?$/.exec(base);
  if (m) {
    const variant = m[2] || '';
    const family = variant === 'highspeed' || variant.endsWith('-highspeed')
      ? 'kimi-highspeed'
      : variant === '256k'
        ? 'kimi-256k'
        : 'kimi-main';
    return { family, version: routingParseVersionParts(m[1]), suffix };
  }
  if (base === 'kimi-code/kimi-for-coding') {
    return { family: 'kimi-main', version: [2, 8], suffix };
  }
  if (base === 'kimi-code/kimi-for-coding-highspeed') {
    return { family: 'kimi-highspeed', version: [2, 7], suffix };
  }

  return null;
}

const KNOWN_LEGACY_PATTERNS = [
  /^gpt-5\./i,
  /^gpt-6(?:\.0|\.1)?-sol$/i,
  /^gpt-6(?:\.0|\.1)?-astra$/i,
  /^claude-(?:opus|sonnet|haiku)-4(?:[.-]\d+)?$/i,
  /^claude-(?:opus|sonnet|fable)-5$/i,
  /^claude-(?:fable|mythos)-5-1$/i,
  /^grok-4\.[0-6](?:-|$)/i,
  /^gemini-2\./i,
  /^gemini-3\.[0-7]-/i,
  /^gemini-3-(?:pro|flash)-preview$/i,
  /^kimi-code\/kimi-for-coding/i,
];

function isLegacyModel(provider, model, catalog) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return false;
  const base = routingBaseModel(raw);
  if (KNOWN_LEGACY_PATTERNS.some((re) => re.test(base))) return true;
  if (!Array.isArray(catalog) || catalog.length === 0) return false;
  const parsed = routingParseModelFamily(provider, raw);
  if (!parsed) return false;
  for (const item of catalog) {
    const itemSlug = String(item || '').trim().toLowerCase();
    if (!itemSlug || ROUTING_EXCLUDED_UPGRADE_SLUGS.has(routingBaseModel(itemSlug))) continue;
    if (/orchestrator/i.test(itemSlug)) continue;
    const other = routingParseModelFamily(provider, itemSlug);
    if (!other || other.family !== parsed.family) continue;
    if (routingCompareVersions(other.version, parsed.version) > 0) return true;
  }
  return false;
}

/**
 * Sağlayıcının canlı kataloğunda aynı ailenin daha yeni kararlı bir sürümü varsa
 * adayı otomatik olarak o son sürüme yükseltir (örn. gpt-5.6-sol → gpt-6.2-sol).
 */
function resolveLatestModelInCatalog(provider, model, catalog) {
  const raw = String(model || '').trim();
  if (!raw || !Array.isArray(catalog) || catalog.length === 0) return raw;
  const parsed = routingParseModelFamily(provider, raw);
  if (!parsed) return raw;

  let bestSlug = null;
  let bestParsed = null;
  const wantedSuffix = parsed.suffix;

  for (const entry of catalog) {
    const candidateSlug = String(entry || '').trim();
    if (!candidateSlug) continue;
    const lower = candidateSlug.toLowerCase();
    if (/orchestrator/i.test(lower)) continue;
    const base = routingBaseModel(lower);
    if (
      ROUTING_EXCLUDED_UPGRADE_SLUGS.has(base) &&
      base !== routingBaseModel(raw)
    ) {
      continue;
    }
    const candidateParsed = routingParseModelFamily(provider, candidateSlug);
    if (!candidateParsed || candidateParsed.family !== parsed.family) continue;

    // Antigravity gibi effort sonekli kataloglarda xhigh/max'a asla otomatik çıkma.
    if (provider === 'antigravity' && (candidateParsed.suffix === 'xhigh' || candidateParsed.suffix === 'max' || candidateParsed.suffix === 'ultra' || candidateParsed.suffix === 'persistent')) {
      continue;
    }

    const cmp = bestParsed ? routingCompareVersions(candidateParsed.version, bestParsed.version) : 1;
    if (cmp > 0) {
      bestSlug = candidateSlug;
      bestParsed = candidateParsed;
    } else if (cmp === 0 && wantedSuffix) {
      const currMatches = bestParsed && bestParsed.suffix === wantedSuffix;
      const nextMatches = candidateParsed.suffix === wantedSuffix;
      if (!currMatches && nextMatches) {
        bestSlug = candidateSlug;
        bestParsed = candidateParsed;
      }
    }
  }

  if (bestSlug && bestParsed && routingCompareVersions(bestParsed.version, parsed.version) >= 0) {
    return bestSlug;
  }
  return raw;
}

/**
 * ClawRouter tarzı <1 ms yerel çok-boyutlu görev karmaşıklık sınıflandırıcısı (TR + EN).
 * - Varsayılan merkez katman: execution (her yapay zekanın en üstünün bir altı).
 * - Karmaşık/mimari/derin hata/güvenlik/kritik inceleme işlerinde otomatik judgment (en üst katman).
 * - Yalnızca kısa salt-okuma / arama / listeleme / basit özet işlerinde context (hızlı keşif).
 */
function classifyTaskTier(prompt, role, tiers) {
  const enabledTiers = Array.isArray(tiers) ? tiers.filter((t) => t && t.enabled) : [];
  const hasTier = (id) => enabledTiers.some((t) => t.id === id);
  const fallbackTier = hasTier('execution')
    ? 'execution'
    : enabledTiers.length > 0
      ? enabledTiers[enabledTiers.length - 1].id
      : null;

  const combined = ((role ? String(role) + ' ' : '') + String(prompt || '')).trim();
  if (!combined) {
    return { tier: fallbackTier, score: 0, reason: null };
  }
  const lower = combined.toLowerCase();

  const judgmentSignals = [
    {
      weight: 2,
      label: 'architecture/design',
      re: /\b(architect\w*|mimari\w*|system\s+design|tasar[ıi]m|refactor\w*|yeniden\s+yap[ıi]land[ıi]r|migrat\w*|blueprint)\b/i,
    },
    {
      weight: 2,
      label: 'deep debugging/root-cause',
      re: /\b(root\s*cause|k[öo]k\s*neden|deadlock|race\s*condition|memory\s*leak|concurren\w*|e[şs]zamanl[ıi]|flaky|deep\s*dive|derin\s*analiz|derinlemesine|hard\s*bug|karma[şs][ıi]k\s*hata)\b/i,
    },
    {
      weight: 2,
      label: 'security/audit/critical review',
      re: /\b(securit\w*|g[üu]venlik|audit|denetim|vulnerabilit\w*|zafiyet|critical|kritik|code\s*review|kod\s*incele\w*|kapsaml[ıi]\s*incele\w*|comprehensive\s*review|trade-?off|algoritm\w*|benchmark|en\s*zor|en\s*do[ğg]ru)\b/i,
    },
    {
      weight: 2,
      label: 'deep reasoning',
      re: /\b(prove|kan[ıi]tla|formal\s*verif|optimiz\w*|performans\s*analiz|bottleneck|darbo[ğg]az|strateji|roadmap|planla\w*|kar[şs][ıi]la[şs]t[ıi]r|compare\s+and\s+evaluate)\b/i,
    },
    {
      weight: 1,
      label: 'multi-file/cross-cutting',
      re: /\b(multi-?file|[çc]ok\s*dosya|end-to-end|u[çc]tan\s*uca|cross-?provider|[çc]apraz|t[üu]m\s*sistem|entire\s*codebase|repo\s*geneli|t[üu]m\s*proje)\b/i,
    },
  ];

  let score = 0;
  const reasons = [];
  for (const sig of judgmentSignals) {
    if (sig.re.test(lower)) {
      score += sig.weight;
      reasons.push(sig.label);
    }
  }

  // Yapısal karmaşıklık boyutları (uzunluk, çoklu madde, yoğun kısıtlar)
  if (combined.length >= 600) {
    score += 1;
    reasons.push('detailed prompt');
  }
  if (combined.length >= 1400) {
    score += 1;
  }
  const bulletLines = (combined.match(/(?:^|\n)\s*(?:[-*•]|\d+[.)])\s+/g) || []).length;
  if (bulletLines >= 3) {
    score += 1;
    reasons.push('multi-step requirements');
  }
  const constraintHits = (
    lower.match(/\b(must|never|always|without|ensure|guarantee|mutlaka|asla|kesinlikle|garanti|bozmadan)\b/g) || []
  ).length;
  if (constraintHits >= 3) {
    score += 1;
    reasons.push('high constraints');
  }

  if (score >= 3 && hasTier('judgment')) {
    return {
      tier: 'judgment',
      score,
      reason: 'high complexity (' + reasons.slice(0, 3).join(', ') + ')',
    };
  }

  // Hafif salt-okuma / keşif kontrolü: yalnızca kısa ve hiçbir yazma/kodlama/düzeltme fiili yoksa.
  const writeOrHeavyAction =
    /\b(implement\w*|write\s+code|kod\s*yaz|kodla|olu[şs]tur|create|fix|d[üu]zelt|patch|yama|refactor|update|g[üu]ncelle|modify|de[ğg]i[şs]tir|edit|d[üu]zenle|ekle|add\s+feature|build|derle|deploy|entegre|integrate|test\s*yaz|write\s*test)\b/i.test(
      lower
    );
  const lightReadSignal =
    /\b(list\w*|listele|find|bul|grep|search|ara|tara|scan|summar\w*|[öo]zetle|read\s+only|sadece\s+oku|where\s+is|nerede|hangi\s+dosya|which\s+file|explorer|scout|ke[şs]if|kontrol\s*et|check\s+status|say\s+whether)\b/i.test(
      lower
    );

  if (score === 0 && combined.length <= 280 && !writeOrHeavyAction && lightReadSignal && hasTier('context')) {
    return {
      tier: 'context',
      score: -1,
      reason: 'lightweight read/search task',
    };
  }

  return {
    tier: fallbackTier,
    score,
    reason: score > 0 ? 'standard-plus work (' + reasons.slice(0, 2).join(', ') + ')' : 'standard work (upper-mid tier)',
  };
}

function routingEnabledTiers(policy) {
  return (policy && Array.isArray(policy.tiers) ? policy.tiers : []).filter((tier) => tier && tier.enabled);
}

function routingTierIndexOf(tiers, provider, model, tierId) {
  if (tierId) {
    const byId = tiers.findIndex((tier) => tier.id === tierId);
    if (byId >= 0) return byId;
  }
  if (!model) return -1;
  const exactMatch = tiers.findIndex((tier) =>
    tier.candidates.some(
      (candidate) =>
        candidate.enabled &&
        (!provider || candidate.provider === provider) &&
        routingSameModel(candidate.model, model)
    )
  );
  if (exactMatch >= 0) return exactMatch;
  // Aile bazlı eşleştirme (ör. eski gpt-5.6-sol sorulursa gpt-6.2-sol'un bulunduğu katmanı bul).
  const reqFamily = routingParseModelFamily(provider, model);
  if (!reqFamily) return -1;
  return tiers.findIndex((tier) =>
    tier.candidates.some((candidate) => {
      if (!candidate.enabled) return false;
      if (provider && candidate.provider !== provider) return false;
      const candFamily = routingParseModelFamily(candidate.provider, candidate.model);
      return Boolean(candFamily && candFamily.family === reqFamily.family);
    })
  );
}

function routingFormatTime(iso) {
  const time = routingTimeOf(iso);
  if (time === null) return null;
  const date = new Date(time);
  const pad = (n) => (n < 10 ? '0' : '') + n;
  return pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function routingDescribe(label, headroom) {
  if (!headroom || headroom.remainingPercent === null) return label + ' has no usage data';
  if (headroom.windowLabel === 'auth-required') return label + ' is not signed in';
  if (headroom.windowLabel === 'rate-limit cooldown') {
    const reset = routingFormatTime(headroom.resetsAt);
    return label + ' recently hit a rate/quota limit' + (reset ? ', cooling down until ' + reset : '');
  }
  const used = Math.round((100 - headroom.remainingPercent) * 10) / 10;
  const windowPart = headroom.windowLabel ? ' of its ' + headroom.windowLabel + ' window' : '';
  const reset = routingFormatTime(headroom.resetsAt);
  return label + ' is at ' + used + '%' + windowPart + (reset ? ', resets ' + reset : '');
}

function routingLabel(provider, model) {
  return model ? provider + '/' + model : provider;
}

function decideSubagentRoute(input) {
  const policy = input.policy || { thresholdPercent: 3, tiers: [], scarceModels: [] };
  const threshold = typeof policy.thresholdPercent === 'number' ? policy.thresholdPercent : 3;
  const tiers = routingEnabledTiers(policy);
  const request = input.request || {};
  const parent = input.parent || {};
  const installed = input.installed || {};
  const catalogs = input.catalogs || {};
  const cooldowns = input.cooldowns || {};
  const headroomCache = {};

  const headroomOf = (provider, model) => {
    const key = provider + '::' + (model ? routingBaseModel(model) : '');
    if (!(key in headroomCache)) {
      const cd = cooldowns[provider];
      if (cd && typeof cd.until === 'number' && cd.until > input.now) {
        headroomCache[key] = {
          state: 'exhausted',
          remainingPercent: 0,
          windowLabel: 'rate-limit cooldown',
          resetsAt: new Date(cd.until).toISOString(),
        };
      } else {
        headroomCache[key] = classifyHeadroom(
          (input.headroom || {})[provider],
          threshold,
          input.now,
          input.staleAfterMs,
          model,
          provider
        );
      }
    }
    return headroomCache[key];
  };

  const resolveCandidateModel = (candidate) => {
    const catalog = catalogs[candidate.provider];
    if (!Array.isArray(catalog) || catalog.length === 0) {
      return candidate.model;
    }
    const upgraded = resolveLatestModelInCatalog(candidate.provider, candidate.model, catalog);
    const existsInCatalog = catalog.some((slug) => routingSameModel(slug, upgraded));
    if (existsInCatalog) return upgraded;
    // Politikadaki model canlı katalogda yoksa (ör. kaldırılmış eski sürüm), canlıdaki olmayan modeli atla.
    return null;
  };

  const requested = { provider: request.provider || null, model: request.model || null };

  const blockedByParent = (candidate, resolvedModel) => {
    if (!policy.avoidParentScarceModels || !parent.provider) return false;
    if (!isScarceModel(resolvedModel, policy.scarceModels)) return false;
    if (parent.model) return routingSameModel(resolvedModel, parent.model);
    return candidate.provider === parent.provider;
  };

  const prepareCandidate = (candidate, allowLegacy) => {
    if (!candidate || !candidate.enabled) return null;
    if (installed[candidate.provider] === false) return null;
    const resolvedModel = resolveCandidateModel(candidate);
    if (!resolvedModel) return null;
    if (!allowLegacy && isLegacyModel(candidate.provider, resolvedModel, catalogs[candidate.provider])) {
      return null;
    }
    if (blockedByParent(candidate, resolvedModel)) return null;
    return Object.assign({}, candidate, { model: resolvedModel });
  };

  // Sağlık kovası: ferah kota (>=15%) > daralan ama eşik üstü kota (>=threshold) > bilinmeyen (unknown).
  // low ve exhausted ASLA dahil edilmez!
  const healthBucket = (headroom) => {
    if (headroom.state === 'ok') {
      if (headroom.remainingPercent !== null && headroom.remainingPercent >= SUBAGENT_COMFORTABLE_HEADROOM_PERCENT) {
        return 0;
      }
      return 1;
    }
    if (headroom.state === 'unknown') return 2;
    return -1;
  };

  const collectFromOrder = (order, filter) => {
    const buckets = [[], [], []];
    const seen = new Set();
    for (const index of order) {
      const tier = tiers[index];
      if (!tier) continue;
      for (const rawCandidate of tier.candidates || []) {
        const candidate = prepareCandidate(rawCandidate, false);
        if (!candidate || (filter && !filter(candidate))) continue;
        const dedupKey = candidate.provider + '/' + routingBaseModel(candidate.model);
        if (seen.has(dedupKey)) continue;
        const headroom = headroomOf(candidate.provider, candidate.model);
        const bucket = healthBucket(headroom);
        if (bucket < 0) continue;
        seen.add(dedupKey);
        buckets[bucket].push({
          candidate,
          headroom,
          tier: tier.id,
        });
      }
    }
    return buckets[0].concat(buckets[1], buckets[2]);
  };

  // Katman arama sırası:
  // - allowStepUp=false (explicit istek veya belirli ucuz tier): önce aynı katman, sonra daha ucuz katmanlar.
  // - allowStepUp=true (otomatik seçimde o katman tamamen tükenmişse): aynı katman → en yakın alt katmanlar → kıt olmayan üst katman.
  const buildSearchOrder = (tierIndex, allowStepUp) => {
    const order = [];
    for (let i = tierIndex; i >= 0; i -= 1) order.push(i);
    if (allowStepUp) {
      for (let i = tierIndex + 1; i < tiers.length; i += 1) order.push(i);
    }
    return order;
  };

  const buildFallbacks = (ranked, primary) => {
    if (!primary || !Array.isArray(ranked)) return [];
    const seenProviders = new Set([primary.candidate.provider + '::' + (primary.headroom.windowLabel || '')]);
    const list = [];
    for (const item of ranked) {
      if (
        item.candidate.provider === primary.candidate.provider &&
        routingSameModel(item.candidate.model, primary.candidate.model)
      ) {
        continue;
      }
      // Farklı sağlayıcıları (veya farklı kota grubunu) öne çıkar.
      const key = item.candidate.provider + '::' + (item.headroom.windowLabel || '');
      if (seenProviders.has(key)) continue;
      seenProviders.add(key);
      list.push({
        provider: item.candidate.provider,
        model: item.candidate.model,
        effort: item.candidate.effort || null,
        tier: item.tier,
        headroom: item.headroom,
      });
      if (list.length >= 3) break;
    }
    return list;
  };

  const result = (action, chosen, note, extra) => {
    const out = {
      action,
      provider: chosen ? chosen.candidate.provider : requested.provider,
      model: chosen ? chosen.candidate.model : requested.model,
      effort: chosen ? chosen.candidate.effort || null : request.effort || null,
      tier: chosen ? chosen.tier : null,
      requested,
      note,
      headroom: chosen
        ? chosen.headroom
        : requested.provider
          ? headroomOf(requested.provider, requested.model)
          : null,
    };
    if (extra && extra.classifiedTier !== undefined) out.classifiedTier = extra.classifiedTier;
    if (extra && extra.classificationReason !== undefined) out.classificationReason = extra.classificationReason;
    if (extra && Array.isArray(extra.fallbacks) && extra.fallbacks.length > 0) {
      out.fallbacks = extra.fallbacks;
    }
    return out;
  };

  if (request.explicitModel && request.model) {
    const provider = request.provider || null;
    const headroom = provider ? headroomOf(provider, request.model) : null;
    const tierIndex = routingTierIndexOf(tiers, provider, request.model, request.tier);

    if (!headroom || headroom.state === 'ok' || headroom.state === 'unknown') {
      const fallbacks =
        tierIndex >= 0
          ? buildFallbacks(
              collectFromOrder(
                buildSearchOrder(tierIndex, false),
                (candidate) => candidate.provider !== provider
              ),
              {
                candidate: { provider, model: request.model, effort: request.effort },
                headroom: headroom || { state: 'unknown', remainingPercent: null, windowLabel: null, resetsAt: null },
                tier: tiers[tierIndex].id,
              }
            )
          : [];
      return result('keep', null, null, { fallbacks });
    }

    const label = routingLabel(provider, request.model);
    const why = routingDescribe(label, headroom);
    if (tierIndex < 0) {
      return result(
        'no-alternative',
        null,
        'requested ' + label + ' kept: ' + why + ', and the model is not in the routing policy, so no equivalent is known'
      );
    }
    const ranked = collectFromOrder(
      buildSearchOrder(tierIndex, false),
      // Kapasite sağlayıcı (veya kota grubu) düzeyindedir: aynı sağlayıcının aynı havuzundaki başka modeline geçme.
      (candidate) => {
        if (candidate.provider !== provider) return true;
        // Antigravity/Claude gibi model-kapsamlı ayrı pencerelerde farklı aileye geçiş mümkünse izin ver.
        const altHeadroom = headroomOf(candidate.provider, candidate.model);
        return altHeadroom.state === 'ok' && altHeadroom.windowLabel !== headroom.windowLabel;
      }
    );
    const chosen = ranked[0] || null;
    if (!chosen) {
      return result(
        'no-alternative',
        null,
        'requested ' + label + ' kept: ' + why + ', and no equivalent or cheaper candidate has headroom'
      );
    }
    return result(
      'reroute',
      chosen,
      'requested ' + label + ', routed to ' + routingLabel(chosen.candidate.provider, chosen.candidate.model) + ' because ' + why,
      { fallbacks: buildFallbacks(ranked, chosen) }
    );
  }

  // Model verilmedi: görev zorluğuna göre katman seç + son nesil + kalan kapasiteyle en iyi adayı bul.
  let tierIndex = -1;
  let classifiedTier = null;
  let classificationReason = null;

  if (request.tier) {
    tierIndex = tiers.findIndex((tier) => tier.id === request.tier);
  } else if (policy.autoClassifyTasks !== false && (request.prompt || request.role)) {
    const classification = classifyTaskTier(request.prompt, request.role, tiers);
    if (classification.tier) {
      classifiedTier = classification.tier;
      classificationReason = classification.reason;
      tierIndex = tiers.findIndex((tier) => tier.id === classification.tier);
    }
  }
  if (tierIndex < 0) tierIndex = tiers.findIndex((tier) => tier.id === 'execution');
  if (tierIndex < 0) tierIndex = tiers.length - 1;
  if (tierIndex < 0) return result('keep', null, null);

  const allowStepUp = !request.tier;
  const order = buildSearchOrder(tierIndex, allowStepUp);
  const providerFilter = request.provider ? (candidate) => candidate.provider === request.provider : null;
  const nonScarceOnStepUp = (candidate) => {
    if (!allowStepUp) return true;
    // Üst katmana zorunlu taşmada kıt modelleri (Fable/Mythos) otomatik seçme.
    const candTierIdx = routingTierIndexOf(tiers, candidate.provider, candidate.model, null);
    if (candTierIdx > tierIndex && isScarceModel(candidate.model, policy.scarceModels)) {
      return false;
    }
    return true;
  };

  let ranked = collectFromOrder(
    order,
    (candidate) => (!providerFilter || providerFilter(candidate)) && nonScarceOnStepUp(candidate)
  );
  let chosen = ranked[0] || null;
  let crossedProvider = false;

  if (!chosen && request.provider) {
    const own = headroomOf(request.provider, null);
    if (own.state === 'low' || own.state === 'exhausted') {
      ranked = collectFromOrder(order, nonScarceOnStepUp);
      chosen = ranked[0] || null;
      crossedProvider = Boolean(chosen);
    }
  }

  if (!chosen) return result('keep', null, null, { classifiedTier, classificationReason });

  const target = routingLabel(chosen.candidate.provider, chosen.candidate.model);
  const tierLabel = (tiers.find((tier) => tier.id === chosen.tier) || {}).label || chosen.tier;
  const reasonPart = classificationReason ? '; task classified as ' + chosen.tier + ' (' + classificationReason + ')' : '';
  const note = crossedProvider
    ? 'no model requested; ' + routingDescribe(request.provider, headroomOf(request.provider, null)) + ', so picked ' + target + ' from the ' + tierLabel + ' tier'
    : 'no model requested; picked ' + target + ' from the ' + tierLabel + ' tier (' + chosen.headroom.state + (chosen.headroom.remainingPercent !== null ? ', ' + chosen.headroom.remainingPercent + '% left' : '') + ')' + reasonPart;

  return result('pick', chosen, note, {
    classifiedTier,
    classificationReason,
    fallbacks: buildFallbacks(ranked, chosen),
  });
}

function annotateSubagentModels(input) {
  const policy = input.policy || { thresholdPercent: 3, tiers: [] };
  const threshold = typeof policy.thresholdPercent === 'number' ? policy.thresholdPercent : 3;
  const providers = {};
  const cooldowns = input.cooldowns || {};

  const providerHeadroom = (provider) => {
    const cd = cooldowns[provider];
    if (cd && typeof cd.until === 'number' && cd.until > input.now) {
      return {
        state: 'exhausted',
        remainingPercent: 0,
        windowLabel: 'rate-limit cooldown',
        resetsAt: new Date(cd.until).toISOString(),
      };
    }
    return classifyHeadroom(
      (input.headroom || {})[provider],
      threshold,
      input.now,
      input.staleAfterMs,
      undefined,
      provider
    );
  };

  for (const tier of policy.tiers || []) {
    for (const candidate of tier.candidates || []) {
      if (!(candidate.provider in providers)) {
        providers[candidate.provider] = providerHeadroom(candidate.provider);
      }
    }
  }
  for (const provider of Object.keys(input.headroom || {})) {
    if (!(provider in providers)) {
      providers[provider] = providerHeadroom(provider);
    }
  }
  const recommended = {};
  for (const tier of routingEnabledTiers(policy)) {
    const decision = decideSubagentRoute({
      request: { tier: tier.id, explicitModel: false },
      parent: input.parent,
      policy,
      headroom: input.headroom,
      now: input.now,
      staleAfterMs: input.staleAfterMs,
      installed: input.installed,
      catalogs: input.catalogs,
      cooldowns: input.cooldowns,
    });
    recommended[tier.id] =
      decision.action === 'pick' && decision.tier === tier.id
        ? { provider: decision.provider, model: decision.model, effort: decision.effort, headroom: decision.headroom }
        : null;
  }
  return { providers, recommended, thresholdPercent: threshold };
}
`;

/**
 * Değerlendirildiğinde saf fonksiyonları içeren nesneyi veren ifade. Yalnızca Node tarafında
 * `vm` ile değerlendirilir (bkz. `createSubagentRouter`); tarayıcıda kullanılmaz.
 */
export const SUBAGENT_ROUTER_EXPRESSION = `(function () {\n${SUBAGENT_ROUTING_SOURCE}\nreturn { classifyHeadroom, decideSubagentRoute, annotateSubagentModels, isScarceModel, classifyTaskTier, resolveLatestModelInCatalog, isLegacyModel };\n})()`;
