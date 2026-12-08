export type HeySovraWakeResult = {
  matched: boolean;
  commandText: string;
  matchedPhrase?: string;
};

type Token = {
  raw: string;
  norm: string;
  start: number;
  end: number;
};

/**
 * Türkçe ASR çıktısını büyük/küçük harf (İ/ı) ve aksan farklarından arındırır.
 * Türkçe harfler (ç, ğ, ı, ö, ş, ü) anlamı koruyacak şekilde küçük harfe indirgenir.
 */
export function normalizeTurkishWakeText(input: string): string {
  return input
    .replace(/İ/g, 'i')
    .replace(/I/g, 'ı')
    .toLocaleLowerCase('tr-TR')
    .normalize('NFC')
    .replace(/\u0307/g, '');
}

const SHORT_PREFIXES = new Set(['hey', 'ey', 'he']);
const GREETING_PREFIXES = new Set(['merhaba', 'selam']);

/** Kısa seslenme önekleri (`hey`/`ey`/`he`) ile güvenle kabul edilen fonetik varyasyonlar. */
const PHONETIC_SOVRA_TARGETS = new Set([
  'sovra',
  'sonra',
  'sofra',
  'sorva',
  'savra',
  'sora',
  'sobra',
  'sevra',
  'sovre',
  'sovram',
  'suvra',
  'sova',
]);

/** Selamlama önekleri (`merhaba`/`selam`) yalnızca doğrudan Sovra varyasyonlarıyla eşleşir. */
const GREETING_SOVRA_TARGETS = new Set([
  'sovra',
  'sorva',
  'savra',
  'sobra',
  'sevra',
  'sovre',
  'sovram',
  'suvra',
  'sova',
]);

/** Tek kelime halinde birleşmiş ASR çıktıları. */
const COMBINED_SINGLE_TOKENS = new Set([
  'heysovra',
  'eysovra',
  'hesovra',
  'heysonra',
  'heysofra',
]);

/** Cümle başında tek başına "sovra, ..." kalıbı için doğrudan ad eşleşmeleri. */
const STANDALONE_HEAD_TARGETS = new Set(['sovra', 'sovram']);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0];
    tokens.push({
      raw,
      norm: normalizeTurkishWakeText(raw),
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return tokens;
}

function cleanCommandTail(rawTail: string): string {
  return rawTail
    .replace(/^[\s,.:;!?—–\-'"“”‘’()[\]]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTwoWordWakePair(first: string, second: string): boolean {
  if (SHORT_PREFIXES.has(first) && PHONETIC_SOVRA_TARGETS.has(second)) {
    return true;
  }
  if (GREETING_PREFIXES.has(first) && GREETING_SOVRA_TARGETS.has(second)) {
    return true;
  }
  return false;
}

/**
 * Türkçe ses tanıma metninde "Hey Sovra" uyandırma ifadesini ve devamındaki komutu algılar.
 * Yanlış pozitifleri önlemek için "sonra" / "sofra" yalnızca "hey"/"ey"/"he" önekiyle,
 * tek başına "sovra" ise yalnızca cümle başında ve devamında en az 2 kelime varsa kabul edilir.
 */
export function detectHeySovraWake(transcript: string): HeySovraWakeResult {
  const raw = typeof transcript === 'string' ? transcript.trim() : '';
  if (!raw) {
    return { matched: false, commandText: '' };
  }

  const tokens = tokenize(raw);
  if (tokens.length === 0) {
    return { matched: false, commandText: '' };
  }

  // 1. Öncelik: 2 kelimelik seslenme veya selamlama kalıpları ("hey sovra", "ey sofra", "merhaba sovra" vb.)
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const first = tokens[i]!;
    const second = tokens[i + 1]!;
    if (isTwoWordWakePair(first.norm, second.norm)) {
      const commandText = cleanCommandTail(raw.slice(second.end));
      return {
        matched: true,
        commandText,
        matchedPhrase: `${first.norm} ${second.norm}`,
      };
    }
  }

  // 2. Birleşik tek token ASR çıktıları ("heysovra ...")
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (COMBINED_SINGLE_TOKENS.has(token.norm)) {
      const commandText = cleanCommandTail(raw.slice(token.end));
      return {
        matched: true,
        commandText,
        matchedPhrase: token.norm,
      };
    }
  }

  // 3. Cümle başında yalnız "sovra, ..." (devamında en az 2 kelime varsa)
  const first = tokens[0]!;
  if (STANDALONE_HEAD_TARGETS.has(first.norm) && tokens.length >= 3) {
    const commandText = cleanCommandTail(raw.slice(first.end));
    return {
      matched: true,
      commandText,
      matchedPhrase: first.norm,
    };
  }

  return { matched: false, commandText: '' };
}
