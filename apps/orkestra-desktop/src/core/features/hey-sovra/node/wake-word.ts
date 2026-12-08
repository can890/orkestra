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

const SHORT_PREFIXES = new Set(['hey', 'ey']);
const STRICT_SHORT_PREFIXES = new Set(['he']);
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
  // "he sonra..." günlük Türkçede sık geçtiği için "he" öneki yalnız doğrudan Sovra varyasyonlarıyla eşleşir.
  if (STRICT_SHORT_PREFIXES.has(first) && GREETING_SOVRA_TARGETS.has(second)) {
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

export type HeySovraCloseResult = {
  matched: boolean;
  matchedPhrase?: string;
  reply: string;
};

const CLOSE_LEADING_SINGLE_WRAPPERS = new Set([
  'tamam',
  'tamamdır',
  'peki',
  'oldu',
  'olur',
  'teşekkürler',
  'teşekkür',
  'sağol',
  'sağolasın',
  'eyvallah',
  'süper',
  'harika',
  'hadi',
  'haydi',
  'artık',
  'şimdilik',
  'lütfen',
  'ya',
  'yahu',
  'kanka',
  'dostum',
  'sovra',
  'sovram',
  'ok',
  'okay',
  'thanks',
]);

const CLOSE_LEADING_DOUBLE_WRAPPERS = new Set([
  'sağ ol',
  'çok teşekkür',
  'çok teşekkürler',
  'teşekkür ederim',
  'teşekkür ediyorum',
  'eline sağlık',
  'elinize sağlık',
  'thank you',
  'hey sovra',
  'ey sovra',
  'he sovra',
  'merhaba sovra',
  'selam sovra',
]);

const CLOSE_TRAILING_SINGLE_WRAPPERS = new Set([
  'lütfen',
  'artık',
  'şimdilik',
  'tamam',
  'peki',
  'teşekkürler',
  'teşekkür',
  'sağol',
  'eyvallah',
  'kanka',
  'dostum',
  'sovra',
  'sovram',
  'ya',
  'yahu',
  'please',
  'thanks',
]);

const CLOSE_TRAILING_DOUBLE_WRAPPERS = new Set([
  'sağ ol',
  'teşekkür ederim',
  'thank you',
  'hey sovra',
]);

const CLOSE_FILLER_ADVERBS = new Set(['artık', 'şimdi', 'şimdilik', 'lütfen']);

const FAREWELL_CLOSE_PHRASES = new Set([
  'görüşürüz',
  'görüşmek üzere',
  'hoşça kal',
  'hoşçakal',
  'kendine iyi bak',
  'bay bay',
  'baybay',
  'bye',
  'bye bye',
  'goodbye',
  'see you',
  'good night',
  'iyi geceler',
]);

export type HeySovraInterruptResult = {
  matched: boolean;
  matchedPhrase?: string;
};

const EXACT_INTERRUPT_PHRASES = new Set([
  'sus',
  'sus artık',
  'susar mısın',
  'dur',
  'durdur',
  'yeter',
  'kes',
  'sessiz',
  'sessiz ol',
  'stop',
  'quiet',
  'be quiet',
  'shut up',
]);

/**
 * Konuşmayı kapatmadan yalnızca anlık sesli yanıtı veya dinlemeyi susturma/durdurma komutlarını
 * ("sus", "dur", "durdur", "yeter" vb.) algılar.
 */
export function detectHeySovraInterruptCommand(transcript: string): HeySovraInterruptResult {
  const raw = typeof transcript === 'string' ? transcript.trim() : '';
  if (!raw) {
    return { matched: false };
  }

  const wake = detectHeySovraWake(raw);
  const effectiveText = wake.matched && wake.commandText ? wake.commandText : raw;

  const words = tokenize(effectiveText).map((t) => t.norm);
  if (words.length === 0) {
    return { matched: false };
  }

  const remaining = stripEdgeWrappers(words);
  if (remaining.length === 0) {
    return { matched: false };
  }

  const core = remaining.join(' ');
  if (EXACT_INTERRUPT_PHRASES.has(core)) {
    return { matched: true, matchedPhrase: core };
  }

  const filteredMiddle = remaining.filter((w) => !CLOSE_FILLER_ADVERBS.has(w));
  if (filteredMiddle.length > 0 && filteredMiddle.length < remaining.length) {
    const compactCore = filteredMiddle.join(' ');
    if (EXACT_INTERRUPT_PHRASES.has(compactCore)) {
      return { matched: true, matchedPhrase: compactCore };
    }
  }

  return { matched: false };
}

const EXACT_CLOSE_PHRASES = new Set([
  'kapat',
  'kapatabilirsin',
  'kapatalım',
  'kapatır mısın',
  'kapatıver',
  'kapatayım',
  'kapatıyorum',
  'kapan',
  'kapanabilirsin',
  'bitir',
  'bitireyim',
  'bitirelim',
  'bitiriyorum',
  'bitirebilirsin',
  'bitirir misin',
  'sonlandır',
  'sonlandırayım',
  'sonlandıralım',
  'sonlandırıyorum',
  'sonlandırabilirsin',
  'bu kadar',
  'bu kadar yeter',
  'bu kadar yeterli',
  'başka bir şey yok',
  'başka birşey yok',
  'başka bir şey istemiyorum',
  'çık',
  'çıkış',
  'çıkış yap',
  'uykuya geç',
  'uykuya dön',
  'beklemeye geç',
  'beklemeye dön',
  'konuşma bitti',
  'sohbet bitti',
  'oturum bitti',
  'işimiz bitti',
  'close',
  'close chat',
  'close panel',
  'end chat',
  'end session',
  'end conversation',
  'stop listening',
  ...FAREWELL_CLOSE_PHRASES,
]);

const CLOSE_TARGETS = new Set([
  'konuşmayı',
  'konuşmamızı',
  'konuşma',
  'sohbeti',
  'sohbetimizi',
  'sohbet',
  'oturumu',
  'oturumumuzu',
  'oturum',
  'paneli',
  'pencereyi',
  'ekranı',
  'botu',
  'asistanı',
  'sesi',
  'sesliyi',
  'sesli sohbeti',
  'sesli konuşmayı',
  'dinlemeyi',
  'mikrofonu',
  'bunu',
  'kendini',
]);

const CLOSE_VERBS = new Set([
  'kapat',
  'kapatabilirsin',
  'kapatalım',
  'kapatır mısın',
  'kapatıver',
  'kapatayım',
  'kapatıyorum',
  'bitir',
  'bitireyim',
  'bitirelim',
  'bitiriyorum',
  'bitirebilirsin',
  'bitirir misin',
  'sonlandır',
  'sonlandırayım',
  'sonlandıralım',
  'sonlandırıyorum',
  'sonlandırabilirsin',
  'durdur',
  'durdurayım',
  'durduralım',
  'kes',
  'keselim',
]);

function stripEdgeWrappers(words: string[]): string[] {
  let start = 0;
  let end = words.length;

  let changed = true;
  while (changed && start < end) {
    changed = false;
    if (end - start >= 2) {
      const headPair = `${words[start]} ${words[start + 1]}`;
      if (CLOSE_LEADING_DOUBLE_WRAPPERS.has(headPair)) {
        start += 2;
        changed = true;
        continue;
      }
    }
    if (CLOSE_LEADING_SINGLE_WRAPPERS.has(words[start]!)) {
      start += 1;
      changed = true;
      continue;
    }
    if (end - start >= 2) {
      const tailPair = `${words[end - 2]} ${words[end - 1]}`;
      if (CLOSE_TRAILING_DOUBLE_WRAPPERS.has(tailPair)) {
        end -= 2;
        changed = true;
        continue;
      }
    }
    if (CLOSE_TRAILING_SINGLE_WRAPPERS.has(words[end - 1]!)) {
      end -= 1;
      changed = true;
    }
  }

  return words.slice(start, end);
}

function matchTargetAndVerb(words: readonly string[]): boolean {
  if (words.length < 2 || words.length > 4) return false;
  for (let split = 1; split < words.length; split += 1) {
    const target = words.slice(0, split).join(' ');
    const verb = words.slice(split).join(' ');
    if (CLOSE_TARGETS.has(target) && CLOSE_VERBS.has(verb)) {
      return true;
    }
  }
  return false;
}

function buildCloseReply(corePhrase: string): string {
  if (corePhrase === 'iyi geceler' || corePhrase === 'good night') {
    return 'İyi geceler, konuşmayı kapattım.';
  }
  if (FAREWELL_CLOSE_PHRASES.has(corePhrase)) {
    return 'Görüşürüz, konuşmayı kapattım.';
  }
  return 'Tamamdır, konuşmayı kapattım.';
}

/**
 * Kullanıcının Hey Sovra oturumunu/panelini kapatma veya konuşmayı bitirme isteğini
 * ("kapat", "konuşmayı bitireyim", "oturumu sonlandır", "görüşürüz" vb.) algılar.
 * Proje görevlerindeki "kapat butonunu düzelt" veya "servisi kapat" gibi ifadelerde
 * yanlış pozitif üretmemek için sarmalayıcı + çekirdek tam eşleşme uygular.
 */
export function detectHeySovraCloseCommand(transcript: string): HeySovraCloseResult {
  const raw = typeof transcript === 'string' ? transcript.trim() : '';
  if (!raw) {
    return { matched: false, reply: '' };
  }

  const wake = detectHeySovraWake(raw);
  const effectiveText = wake.matched && wake.commandText ? wake.commandText : raw;

  const words = tokenize(effectiveText).map((t) => t.norm);
  if (words.length === 0) {
    return { matched: false, reply: '' };
  }

  const remaining = stripEdgeWrappers(words);
  if (remaining.length === 0) {
    return { matched: false, reply: '' };
  }

  const core = remaining.join(' ');
  if (EXACT_CLOSE_PHRASES.has(core) || matchTargetAndVerb(remaining)) {
    return {
      matched: true,
      matchedPhrase: core,
      reply: buildCloseReply(core),
    };
  }

  const filteredMiddle = remaining.filter((w) => !CLOSE_FILLER_ADVERBS.has(w));
  if (filteredMiddle.length > 0 && filteredMiddle.length < remaining.length) {
    const compactCore = filteredMiddle.join(' ');
    if (EXACT_CLOSE_PHRASES.has(compactCore) || matchTargetAndVerb(filteredMiddle)) {
      return {
        matched: true,
        matchedPhrase: compactCore,
        reply: buildCloseReply(compactCore),
      };
    }
  }

  return { matched: false, reply: '' };
}
