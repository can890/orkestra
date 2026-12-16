import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SLASH_COMMAND_RE = /^\s*\/[a-z][\w-]*(?:\s|$)/i;

/** Explicit Cinetic / Remotion video mentions that always activate Cinetic v3 Studio. */
const EXPLICIT_CINETIC_RE =
  /(?:^|[\s(])(?:\$?cinetic(?:-studio)?)\b|\bremotion\s+(?:video\w*|film\w*|klip\w*|klib\w*|reel\w*|teaser\w*)\b/;

/** Strong non-film video tasks (HTML tag bugs, downloading, transcribing, watching). */
const NON_FILM_VIDEO_GUARD_RE =
  /<\s*video\b|\bhtml\s+video\s+(?:tag|element)\b|\bvideo\s+(?:tag|element|etiket\w*)\b|\b(?:youtube|yt-dlp|video\w*)\s+(?:indir\w*|download\w*|transkrib\w*|transcrib\w*|izle\w*|watch\w*|oynat\w*|play\w*|ozetle\w*|summariz\w*)\b|\b(?:download\w*|transcrib\w*|watch\w*|summariz\w*)\s+(?:this\s+|the\s+|a\s+)?(?:youtube\s+)?video\b|\bvideo\s+(?:transkripsiyon\w*|transcription\w*|indirme\w*|indirici\w*|downloader\w*)\b/;

/** Direct English & Turkish motion-design, launch-film, product-video, kinetic-type, and edit-review phrases. */
const DIRECT_MOTION_DESIGN_PHRASES_RE = new RegExp(
  [
    // English launch/product/promo/demo/explainer/VFX films
    '\\blaunch\\s+(?:film|video|teaser|reel)s?\\b',
    '\\bproduct\\s+(?:video|film|promo|teaser|reel|update\\s+video|demo\\s+video|showcase\\s+video)s?\\b',
    '\\bfeature\\s+(?:film|video|demo\\s+video|launch\\s+video)s?\\b',
    '\\b(?:promo|promotional)\\s+(?:video|film|reel|teaser)s?\\b',
    '\\bexplainer\\s+(?:video|film)s?\\b',
    '\\bvisual\\s+articles?\\b',
    '\\b(?:showcase|demo)\\s+(?:video|film)s?\\b',
    '\\bsizzle\\s+reels?\\b',
    '\\b(?:code\\s+video|video\\s+from\\s+code|programmatic\\s+video)\\b',
    '\\bvfx\\s+(?:video|film|sequence|shot)s?\\b',
    // Turkish launch/product/promo/demo/explainer films (ASCII-folded)
    '\\blansman\\s+(?:film\\w*|video\\w*|klip\\w*|klib\\w*|teaser\\w*)\\b',
    '\\btanitim\\s+(?:film\\w*|video\\w*|klip\\w*|klib\\w*)\\b',
    '\\burun\\s+(?:video\\w*|film\\w*|tanitim\\w*|guncelleme\\s+video\\w*)\\b',
    '\\bozellik\\s+(?:video\\w*|film\\w*|tanitim\\w*)\\b',
    '\\baciklayici\\s+(?:video\\w*|film\\w*)\\b',
    '\\bgorsel\\s+makale\\w*\\b',
    '\\breklam\\s+(?:film\\w*|video\\w*)\\b',
    '\\bdemo\\s+(?:video\\w*|film\\w*)\\b',
    '\\bkod(?:la|dan|\\s+ile)\\s+(?:video\\w*|film\\w*)\\b',
    '\\b(?:video|film)\\s+olustur\\w*\\b',
    // Motion design, kinetic typography, animated UI, and edit/pace review
    '\\bmotion\\s+(?:design|graphics?)\\b',
    '\\bkinetic\\s+(?:typography|type)\\b',
    '\\banimated\\s+(?:ui|interface|product\\s+ui)\\b',
    '\\bhareket\\s+tasarim\\w*\\b',
    '\\bhareketli\\s+grafik\\w*\\b',
    '\\bkinetik\\s+(?:tipografi\\w*|yazi\\w*)\\b',
    '\\banimasyonlu\\s+(?:arayuz\\w*|ui)\\b',
    '\\b(?:video\\s+)?kurgu\\s+(?:incele\\w*|analiz\\w*)\\b',
    '\\btempo\\s+analiz\\w*\\b',
    '\\b(?:edit|pace|pacing|cut)\\s+review\\b',
    '\\bvideo\\s+pacing\\b',
  ].join('|')
);

/** Normal CSS / React / frontend UI micro-animation guardrails. */
const CSS_MICRO_ANIMATION_GUARD_RE =
  /\b(?:css|tailwind|keyframe\w*|hover|focus|button|buton|modal|dialog|drawer|dropdown|accordion|tooltip|popover|skeleton|spinner|loader|loading|navbar|sidebar|tab|card|kart)\s+(?:animation\w*|transition\w*|animasyon\w*)\b|\b(?:animation\w*|transition\w*|animasyon\w*)\s+(?:of|for|on|in)\s+(?:the\s+)?(?:button|modal|drawer|dropdown|tooltip|card|hover|css|tailwind)\b/;

/** Combo 1: strong cinematic/promo/motion modifier paired with a film/reel/teaser/intro/outro deliverable. */
const STRONG_MOTION_MODIFIER_RE =
  /\b(?:launch\w*|lansman\w*|promo\w*|tanitim\w*|reklam\w*|showcase\w*|explainer\w*|aciklayici\w*|kinetic\w*|kinetik\w*|tipografi\w*|typography\w*|vfx|storyboard\w*|sizzle|keynote\w*)\b/;
const DELIVERABLE_MEDIA_NOUN_RE =
  /\b(?:video\w*|film\w*|klip\w*|klib\w*|teaser\w*|reel\w*|intro\w*|outro\w*|fragman\w*|spot\w*)\b/;

/** Combo 2: animated UI / intro / outro showcase phrasing (e.g. "arayüzü gösteren animasyonlu bir demo hazırla"). */
const ANIMATION_WORD_RE = /\b(?:animasyon\w*|animated|animation\w*)\b/;
const ANIMATED_SHOWCASE_ANCHOR_RE =
  /\b(?:intro\w*|outro\w*|reel\w*|teaser\w*|fragman\w*|video\w*|film\w*|klip\w*|klib\w*|storyboard\w*|showcase\w*|tanitim\w*|lansman\w*)\b/;
const UI_DEMO_PAIR_UI_RE = /\b(?:arayuz\w*|ui|interface)\b/;
const UI_DEMO_PAIR_DEMO_RE = /\b(?:demo\w*|showcase\w*|sunum\w*|tanitim\w*)\b/;

/** Combo 3: product/app/feature/UI/article/code video creation request (excluding player/upload/bug tasks). */
const PRODUCT_SUBJECT_RE =
  /\b(?:product\w*|urun\w*|feature\w*|ozellik\w*|app|uygulama\w*|arayuz\w*|ui|brand\w*|marka\w*|startup\w*|saas|makale\w*|article\w*|code|kod\w*|demo\w*)\b/;
const CREATION_VERB_RE =
  /\b(?:create\w*|make|making|build\w*|generate\w*|produce\w*|render\w*|craft\w*|design\w*|animate\w*|hazirla\w*|yap\w*|uret\w*|olustur\w*|cikar\w*|tasarla\w*|donustur\w*|cevir\w*)\b/;
const SOFTWARE_VIDEO_EXCLUSION_RE =
  /\b(?:player|oynatici\w*|upload\w*|yukle\w*|stream\w*|webrtc|hls|codec|decoder|encoder|thumbnail\w*|autoplay|controls|muted|component\w*|bilesen\w*|endpoint\w*|api|bug\w*|hata\w*|fix\w*|duzelt\w*|test\w*|schema|migration\w*)\b/;

/** Combo 4: video/film/edit pacing, rhythm, or cut review. */
const EDIT_SUBJECT_RE = /\b(?:video\w*|film\w*|klip\w*|klib\w*|edit\w*|kurgu\w*|montaj\w*|cuts?)\b/;
const REVIEW_VERB_RE =
  /\b(?:review\w*|analy[sz]\w*|critique\w*|audit\w*|check\w*|incele\w*|analiz\w*|degerlendir\w*|elestir\w*)\b/;
const PACING_CUE_RE =
  /\b(?:pac(?:e|ing)|tempo\w*|rhythm\w*|ritim\w*|kurgu\w*|montaj\w*|cuts|kesme\w*|gecis\w*|timing|zamanlama\w*)\b/;

export type CineticPolicyState = {
  version: string;
  enabled: boolean;
  autoTrigger: boolean;
  skillDir: string | null;
  scriptsDir: string | null;
  pythonPath: string | null;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  depsReady: boolean;
  missingPackages: string[];
  syncedAgents: string[];
  updatedAt: number | null;
};

type RawCineticPolicyState = {
  version?: unknown;
  enabled?: unknown;
  autoTrigger?: unknown;
  skillDir?: unknown;
  scriptsDir?: unknown;
  pythonPath?: unknown;
  ffmpegPath?: unknown;
  ffprobePath?: unknown;
  depsReady?: unknown;
  missingPackages?: unknown;
  syncedAgents?: unknown;
  updatedAt?: unknown;
};

let cachedState: {
  path: string;
  mtimeMs: number;
  size: number;
  state: CineticPolicyState | null;
} | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readOptionalFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

function hasExplicitStateEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SOVRA_CINETIC_STATE_FILE?.trim() || env.SOVRA_CINETIC_STATE_DIR?.trim());
}

function normalizeForIntent(prompt: string): string {
  return prompt
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9$<>\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatRuntimeSummary(state: CineticPolicyState | null): string | null {
  if (!state) return null;
  const parts: string[] = [];
  if (state.version) parts.push(`version=${state.version}`);
  if (state.skillDir) parts.push(`skillDir=${state.skillDir}`);
  if (state.scriptsDir) parts.push(`scriptsDir=${state.scriptsDir}`);
  if (state.pythonPath) parts.push(`pythonPath=${state.pythonPath}`);
  parts.push(`depsReady=${state.depsReady ? 'true' : 'false'}`);
  if (!state.depsReady && state.missingPackages.length > 0) {
    parts.push(`missingPackages=${state.missingPackages.join(',')}`);
  }
  return parts.length > 0 ? parts.join(' | ') : null;
}

/** Clears the mtime-based Cinetic policy state cache (for unit tests). */
export function resetCineticPolicyCacheForTests(): void {
  cachedState = null;
}

/** Resolves the shared Cinetic v3 Studio state JSON path. */
export function resolveCineticStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const fileOverride = env.SOVRA_CINETIC_STATE_FILE?.trim();
  if (fileOverride) return fileOverride;
  const dirOverride = env.SOVRA_CINETIC_STATE_DIR?.trim();
  if (dirOverride) return join(dirOverride, 'state.json');
  const home = env.HOME?.trim() || homedir();
  return join(home, '.local', 'share', 'sovra-cinetic', 'state.json');
}

/**
 * Reads the persisted Cinetic v3 Studio state file with `(path, mtimeMs, size)` caching.
 * Under Vitest, returns `null` unless `SOVRA_CINETIC_STATE_FILE` or `SOVRA_CINETIC_STATE_DIR`
 * is explicitly set so unit tests never accidentally read the developer's home directory.
 */
export function readCineticPolicyState(
  env: NodeJS.ProcessEnv = process.env
): CineticPolicyState | null {
  if (env.VITEST && !hasExplicitStateEnv(env)) {
    return null;
  }

  try {
    const filePath = resolveCineticStateFile(env);
    if (!existsSync(filePath)) {
      cachedState = null;
      return null;
    }

    const stat = statSync(filePath);
    if (
      cachedState &&
      cachedState.path === filePath &&
      cachedState.mtimeMs === stat.mtimeMs &&
      cachedState.size === stat.size
    ) {
      return cachedState.state;
    }

    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as RawCineticPolicyState;
    if (!isRecord(raw)) {
      cachedState = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, state: null };
      return null;
    }

    const hasRecognizedField =
      typeof raw.enabled === 'boolean' ||
      typeof raw.autoTrigger === 'boolean' ||
      typeof raw.version === 'string' ||
      typeof raw.depsReady === 'boolean' ||
      typeof raw.skillDir === 'string' ||
      typeof raw.scriptsDir === 'string' ||
      typeof raw.pythonPath === 'string';

    if (!hasRecognizedField) {
      cachedState = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, state: null };
      return null;
    }

    const state: CineticPolicyState = {
      version: readOptionalString(raw.version) ?? '3.0.0',
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      autoTrigger: typeof raw.autoTrigger === 'boolean' ? raw.autoTrigger : true,
      skillDir: readOptionalString(raw.skillDir),
      scriptsDir: readOptionalString(raw.scriptsDir),
      pythonPath: readOptionalString(raw.pythonPath),
      ffmpegPath: readOptionalString(raw.ffmpegPath),
      ffprobePath: readOptionalString(raw.ffprobePath),
      depsReady: raw.depsReady === true,
      missingPackages: readStringArray(raw.missingPackages),
      syncedAgents: readStringArray(raw.syncedAgents),
      updatedAt: readOptionalFiniteNumber(raw.updatedAt),
    };

    cachedState = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, state };
    return state;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when `prompt` clearly asks for Cinetic v3 Studio or a motion-design,
 * launch/product/demo film, kinetic typography, animated UI showcase, VFX video, or edit/pace review.
 */
export function matchesCineticMotionDesignIntent(prompt: string): boolean {
  if (!prompt || !prompt.trim()) return false;
  if (SLASH_COMMAND_RE.test(prompt)) return false;

  const normalized = normalizeForIntent(prompt);
  if (!normalized) return false;

  // Tier 1: Explicit Cinetic / Remotion video mentions always match.
  if (EXPLICIT_CINETIC_RE.test(normalized)) return true;

  // Guardrail: never trigger on HTML <video> tags or video download/transcribe/watch utilities.
  if (NON_FILM_VIDEO_GUARD_RE.test(normalized)) return false;

  // Tier 2: Direct English & Turkish motion-design / launch-film / edit-review phrases.
  if (DIRECT_MOTION_DESIGN_PHRASES_RE.test(normalized)) return true;

  // Guardrail: never trigger on normal CSS / React / frontend UI micro-animations.
  if (CSS_MICRO_ANIMATION_GUARD_RE.test(normalized)) return false;

  // Tier 3: Smart two-part combos.
  if (STRONG_MOTION_MODIFIER_RE.test(normalized) && DELIVERABLE_MEDIA_NOUN_RE.test(normalized)) {
    return true;
  }

  if (ANIMATION_WORD_RE.test(normalized)) {
    if (ANIMATED_SHOWCASE_ANCHOR_RE.test(normalized)) return true;
    if (UI_DEMO_PAIR_UI_RE.test(normalized) && UI_DEMO_PAIR_DEMO_RE.test(normalized)) {
      return true;
    }
  }

  if (
    DELIVERABLE_MEDIA_NOUN_RE.test(normalized) &&
    PRODUCT_SUBJECT_RE.test(normalized) &&
    CREATION_VERB_RE.test(normalized) &&
    !SOFTWARE_VIDEO_EXCLUSION_RE.test(normalized)
  ) {
    return true;
  }

  if (
    EDIT_SUBJECT_RE.test(normalized) &&
    REVIEW_VERB_RE.test(normalized) &&
    PACING_CUE_RE.test(normalized)
  ) {
    return true;
  }

  return false;
}

/**
 * Produces hidden Cinetic v3 Studio orchestration instructions for any ACP provider when the user's
 * prompt expresses motion-design, launch/product/demo video, kinetic typography, animated UI, VFX,
 * or video pacing/edit review intent and Cinetic Studio auto-triggering is active.
 */
export function cineticStudioInstructions(
  providerId: string,
  prompt: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (!providerId?.trim() || !prompt?.trim()) return undefined;
  if (SLASH_COMMAND_RE.test(prompt)) return undefined;
  if (!matchesCineticMotionDesignIntent(prompt)) return undefined;

  const state = readCineticPolicyState(env);
  if (state === null) {
    if (env.VITEST) return undefined;
    const defaultSkillMd = join(
      env.HOME?.trim() || homedir(),
      '.agents',
      'skills',
      'cinetic-studio',
      'SKILL.md'
    );
    if (!existsSync(defaultSkillMd)) return undefined;
  } else if (!state.enabled || !state.autoTrigger) {
    return undefined;
  }

  const runtimeSummary = formatRuntimeSummary(state);
  const header = runtimeSummary
    ? `Cinetic v3 Studio (Leonxlnx/cinetic) is natively integrated in Sovra via the orkestra-cinetic MCP server and the synced cinetic-studio skill (${runtimeSummary}).`
    : 'Cinetic v3 Studio (Leonxlnx/cinetic) is natively integrated in Sovra via the orkestra-cinetic MCP server and the synced cinetic-studio skill.';

  return [
    header,
    'Automatically use Cinetic v3 Studio for this motion-design, film, or video task without asking the user to manually invoke $cinetic-studio or manually install Python packages:',
    '1) Call cinetic_status on orkestra-cinetic (and call cinetic_ensure_ready if depsReady is false or the managed runtime is missing).',
    '2) Call cinetic_load_guide (guide="skill" and guide="effects" or "launch") before storyboarding, and call cinetic_suggest_sound for music/SFX curation.',
    '3) Author rebuildable film source outside the skill directory, run Cinetic Studio Python scripts (stage.py, fx.py, kinetic.py, motion.py, lettering.py, rhythm.py, tempo.py, review.py, listen.py) via cinetic_run_tool or the managed pythonPath + scriptsDir, verify pacing/color/frames, and deliver the final .mp4 embedded as [filename](<absolute path>) plus editable source and credits.',
    '4) For code-driven motion design, launch films, product demos, kinetic typography, animated UI, visual articles, explainers, VFX sequences, and edit/pace review, prefer Cinetic v3 Studio (deterministic, editable source, 60fps crisp typography, 0 credits) over generic generative video tools unless the user specifically asks for photorealistic AI video footage.',
  ].join(' ');
}
