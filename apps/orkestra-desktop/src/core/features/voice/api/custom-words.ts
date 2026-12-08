/**
 * Turkish-Unicode-safe custom dictionary post-processor for voice dictation (Feature #9).
 * Adapted from T3 Code (MIT License) customWords.ts & postProcessing.ts.
 *
 * Handles:
 * - Turkish dotted/dotless İ/I/ı folding (`foldTurkishForMatch`)
 * - Turkish apostrophe suffixes (`Supabase'de`, `TypeScript'in` -> preserves suffix!)
 * - Exact casing restoration (`Next.js`, `PostgreSQL`, `Sovra`, `Tailscale`)
 */

export function foldTurkishForMatch(input: string): string {
  return input
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .replace(/ı/g, 'i')
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces case-insensitive / Turkish-folded matches of custom technical words
 * while preserving attached Turkish apostrophe suffixes (e.g. `supabase'de` -> `Supabase'de`).
 */
export function applyCustomWords(text: string, customWords: readonly string[]): string {
  if (!text || customWords.length === 0) return text;
  const cleaned = customWords
    .map((w) => w.trim())
    .filter((w) => w.length >= 2)
    .sort((a, b) => b.length - a.length);
  if (cleaned.length === 0) return text;

  // Build lookup by Turkish-folded form
  const byFolded = new Map<string, string>();
  for (const word of cleaned) {
    const key = foldTurkishForMatch(word);
    if (!byFolded.has(key)) byFolded.set(key, word);
  }

  // Build regex over folded string, then splice original text at exact indices
  const foldedText = foldTurkishForMatch(text);
  const pattern = [...byFolded.keys()].map(escapeRegExp).join('|');
  if (!pattern) return text;
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_])(${pattern})(?=(?:'[\\p{L}]+)?(?![\\p{L}\\p{N}_]))`,
    'gu'
  );

  let out = '';
  let lastIndex = 0;
  for (const match of foldedText.matchAll(re)) {
    const start = match.index ?? 0;
    const matchedFolded = match[1]!;
    const replacement = byFolded.get(matchedFolded);
    if (!replacement) continue;
    out += text.slice(lastIndex, start) + replacement;
    lastIndex = start + matchedFolded.length;
  }
  out += text.slice(lastIndex);
  return out;
}

/**
 * Türkçe fonetik ses tanıma çıktılarında sık ayrılan veya İngilizce telaffuzla
 * yazılan geliştirici terimlerini (gündelik Türkçe kelimelerle çakışmayan güvenli çiftler)
 * doğru teknik yazılışına çevirir.
 */
const BUILTIN_TECH_PHONETIC_FIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\p{N}_])(?:git\s+hop|git\s*hub|githab|githap)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'GitHub',
  ],
  [/(?<![\p{L}\p{N}_])(?:git\s*lab)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'GitLab'],
  [
    /(?<![\p{L}\p{N}_])(?:type\s*script|tayp\s*skript|taypskript)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'TypeScript',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:java\s*script|cava\s*skript|cavaskript)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'JavaScript',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:chat\s*gpt|çet\s*g\s*p\s*t)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'ChatGPT',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:open\s*ai|opın\s*ey\s*ay)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'OpenAI',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:vs\s+code|vi\s+es\s+kod)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'VS Code',
  ],
  [/(?<![\p{L}\p{N}_])(?:mac\s*os|mek\s+o\s+es)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'macOS'],
  [
    /(?<![\p{L}\p{N}_])(?:next\s+js|nekst\s+ce\s+es)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'Next.js',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:node\s+js|nod\s+ce\s+es)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'Node.js',
  ],
  [/(?<![\p{L}\p{N}_])(?:supa\s*base|supabeys)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'Supabase'],
  [/(?<![\p{L}\p{N}_])(?:postgre\s*sql)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'PostgreSQL'],
  [/(?<![\p{L}\p{N}_])(?:pull\s+request)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'Pull Request'],
  [
    /(?<![\p{L}\p{N}_])(?:can\s+seller\s+(?:ey\s*ay|ai)|canseller\s*ai|cansellerai)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'Can Seller AI',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:şopify|sopify|şopifay|shopifay)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'Shopify',
  ],
  [
    /(?<![\p{L}\p{N}_])(?:drop\s*nio|dropniyo|drop\s*niyo)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu,
    'DropNio',
  ],
  [/(?<![\p{L}\p{N}_])(?:huavey|huavei|huawei)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'Huawei'],
  [/(?<![\p{L}\p{N}_])(?:tv\s+kontrol)(?=(?:'[\p{L}]+)?(?![\p{L}\p{N}_]))/giu, 'TV Kontrol'],
];

export function applyTechPhoneticFixes(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [pattern, replacement] of BUILTIN_TECH_PHONETIC_FIXES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Hey Sovra sesli komutlarında sık anılan proje ve cihaz adları. */
export const HEY_SOVRA_SPOKEN_PROJECT_ALIASES: readonly string[] = [
  'Hey Sovra',
  'Sovra',
  'Orkestra',
  'Can Seller AI',
  'Shopify',
  'DropNio',
  'Merce',
  'TV Kontrol',
  'Atlas',
  'Senkro',
  'Huawei',
];

/** Anlık Türkçe dikte hotword listesi (kullanıcı sözlüğü + sık kullanılan geliştirici terimleri). */
export const DEFAULT_TURKISH_STT_HOTWORDS: readonly string[] = [
  'Sovra',
  'Orkestra',
  'Atlas',
  'Huawei',
  'Can Seller AI',
  'Shopify',
  'DropNio',
  'Merce',
  'TV Kontrol',
  'Senkro',
  'GitHub',
  'TypeScript',
  'JavaScript',
  'Python',
  'Docker',
  'Supabase',
  'Claude',
  'Gemini',
  'Codex',
  'macOS',
];

export function buildStreamingHotwords(customWords: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const word of [...customWords, ...DEFAULT_TURKISH_STT_HOTWORDS]) {
    const clean = word.trim();
    if (clean.length < 2) continue;
    const key = foldTurkishForMatch(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
    if (merged.length >= 60) break;
  }
  return merged;
}

/** Builds a concise Whisper initial prompt hint from custom words (max ~220 chars). */
export function buildWhisperCustomWordsPrompt(customWords: readonly string[]): string | undefined {
  const unique = [...new Set(customWords.map((w) => w.trim()).filter(Boolean))];
  if (unique.length === 0) return undefined;
  let prompt = '';
  for (const word of unique) {
    const candidate = prompt ? `${prompt}, ${word}` : word;
    if (candidate.length > 220) break;
    prompt = candidate;
  }
  return prompt || undefined;
}
