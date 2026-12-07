// Asistan yanıtındaki Markdown'u sesli okunabilir düz metne çevirir. Kod blokları, tablolar,
// bağlantı adresleri ve biçimlendirme işaretleri okunmaz; uzun yanıtlar cümle sınırında kesilir.

export type SpeechTextOptions = {
  /** Okunacak en fazla karakter. */
  maxChars: number;
  /** Atlanan kod bloğunun yerine okunacak kısa ifade; boş dize hiçbir şey okumaz. */
  codeBlockPlaceholder?: string;
  /** Metin kesildiğinde sona eklenecek ifade. */
  truncationSuffix?: string;
};

const DEFAULT_CODE_PLACEHOLDER = '(kod bloğu atlandı)';
const DEFAULT_TRUNCATION_SUFFIX = '… Yanıtın devamı ekranda.';

export function markdownToSpeechText(markdown: string, options: SpeechTextOptions): string {
  const codePlaceholder = options.codeBlockPlaceholder ?? DEFAULT_CODE_PLACEHOLDER;
  let text = markdown.replace(/\r\n?/g, '\n');

  // Çitli kod blokları (``` ya da ~~~), kapanmamış olanlar dahil.
  text = stripFencedCode(text, codePlaceholder);
  // HTML yorumları ve etiketleri.
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<\/?[A-Za-z][^>\n]*>/g, ' ');

  const lines: string[] = [];
  for (const rawLine of text.split('\n')) {
    let line = rawLine;
    // Tablo satırları ve ayraçlar okunmaz.
    if (/^\s*\|.*\|\s*$/.test(line)) continue;
    // Yatay çizgiler.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;
    // 4 boşluk/sekme girintili kod satırları.
    if (/^( {4}|\t)/.test(line) && line.trim().length > 0) continue;
    const structural = /^\s{0,3}#{1,6}\s+|^\s*[-*+]\s+|^\s*\d+[.)]\s+/.test(line);
    line = line
      .replace(/^\s{0,3}#{1,6}\s+/, '') // başlık işaretleri
      .replace(/^\s*>\s?/, '') // alıntı
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '') // görev listesi
      .replace(/^\s*[-*+]\s+/, '') // madde işaretleri
      .replace(/^\s*(\d+)[.)]\s+/, '$1. '); // numaralı liste
    // Başlık ve madde satırları ayrı cümleler gibi okunur.
    lines.push(structural ? endSentence(line) : line);
  }
  text = lines.join('\n');

  text = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // görseller: alt metin
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // bağlantılar: yalnızca metin
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1') // referans bağlantılar
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, '') // referans tanımları
    .replace(/<?https?:\/\/[^\s>)]+>?/g, 'bağlantı') // çıplak adresler
    .replace(/`([^`\n]+)`/g, '$1') // satır içi kod
    .replace(/(\*\*|__)(.+?)\1/g, '$2') // kalın
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, '$1$2') // italik *
    .replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, '$1$2') // italik _
    .replace(/~~(.+?)~~/g, '$1') // üstü çizili
    .replace(/:[a-z0-9_+-]+:/g, ' '); // :emoji: kısa kodları

  // Boşlukları sadeleştir: paragraflar cümle olarak birleşir.
  text = text
    .split(/\n{2,}/)
    .map((paragraph) =>
      paragraph
        .replace(/\s*\n\s*/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim()
    )
    .filter((paragraph) => paragraph.length > 0)
    .map(endSentence)
    .join(' ')
    .trim();

  return truncateAtSentence(
    text,
    options.maxChars,
    options.truncationSuffix ?? DEFAULT_TRUNCATION_SUFFIX
  );
}

const SHORT_SPEECH_SINGLE_CHUNK_LIMIT = 220;
const FIRST_CHUNK_MAX_CHARS = 180;
const NEXT_CHUNK_MAX_CHARS = 320;

/**
 * Uzun konuşma metnini hızlı ilk ses çıkışı için cümle sınırlarından parçalara böler.
 * Kısa metinler (<= 220 karakter) tek parça kalır; uzun özetlerde ilk cümle kısa tutulur
 * ki oynatma ~0.3-0.5 sn içinde başlarken sonraki parçalar arka planda önden hazırlanabilsin.
 */
export function splitSpeechChunks(
  rawText: string,
  options?: { singleChunkLimit?: number; firstChunkMax?: number; nextChunkMax?: number }
): string[] {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const singleLimit = options?.singleChunkLimit ?? SHORT_SPEECH_SINGLE_CHUNK_LIMIT;
  if (text.length <= singleLimit) return [text];

  const firstMax = options?.firstChunkMax ?? FIRST_CHUNK_MAX_CHARS;
  const nextMax = options?.nextChunkMax ?? NEXT_CHUNK_MAX_CHARS;

  // Cümle sonu noktalama işaretlerinden böl (yaygın Türkçe kısaltmaları ve ondalıkları koru).
  const sentences: string[] = [];
  const rawParts = text.split(/(?<=[.!?…])\s+/u);
  const abbrevEnd = /(?:^|\s)(?:dr|prof|doç|vb|vs|örn|sn|dk|sa|st|no|sf|yy|m|cm|mm|kg|gr|tl)\.$/iu;
  for (const part of rawParts) {
    const clean = part.trim();
    if (!clean) continue;
    if (sentences.length > 0 && abbrevEnd.test(sentences[sentences.length - 1]!)) {
      sentences[sentences.length - 1] = `${sentences[sentences.length - 1]} ${clean}`;
    } else {
      sentences.push(clean);
    }
  }

  // Çok uzun tek cümleleri virgül/noktalı virgül veya kelime sınırından böl.
  const atomic: string[] = [];
  for (const sentence of sentences) {
    const limit = atomic.length === 0 ? firstMax : nextMax;
    if (sentence.length <= limit) {
      atomic.push(sentence);
      continue;
    }
    let remaining = sentence;
    while (remaining.length > limit) {
      const slice = remaining.slice(0, limit);
      const softBreak = Math.max(
        slice.lastIndexOf('; '),
        slice.lastIndexOf(': '),
        slice.lastIndexOf(', ')
      );
      const wordBreak = slice.lastIndexOf(' ');
      const cut =
        softBreak >= Math.floor(limit * 0.45)
          ? softBreak + 1
          : wordBreak >= Math.floor(limit * 0.4)
            ? wordBreak
            : limit;
      atomic.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) atomic.push(remaining);
  }

  // İlk parçayı kısa tutup sonraki kısa cümleleri akıcı paketlerde birleştir.
  const chunks: string[] = [];
  for (const piece of atomic) {
    if (chunks.length === 0) {
      chunks.push(piece);
      continue;
    }
    if (chunks.length > 1 && chunks[chunks.length - 1]!.length + 1 + piece.length <= nextMax) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks.filter(Boolean);
}

/** Çitli blokları satır satır atlar; kapanış çiti açılışla aynı karakterden en az o kadar olmalı. */
function stripFencedCode(text: string, placeholder: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const match = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (match) {
        fence = match[1];
        if (placeholder) out.push('', placeholder, '');
        continue;
      }
      out.push(line);
    } else if (
      match &&
      match[1][0] === fence[0] &&
      match[1].length >= fence.length &&
      line.trim() === match[1]
    ) {
      fence = null;
    }
  }
  return out.join('\n');
}

function endSentence(value: string): string {
  const trimmed = value.trimEnd();
  if (trimmed.length === 0 || /[.!?…:;,]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

function truncateAtSentence(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(0, maxChars - suffix.length);
  const slice = text.slice(0, budget);
  const sentenceEnd = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
    slice.lastIndexOf('… ')
  );
  // Cümle sınırı çok erkense kelime sınırında kes.
  const cut =
    sentenceEnd >= budget * 0.5 ? sentenceEnd + 1 : Math.max(slice.lastIndexOf(' '), 0) || budget;
  return `${slice.slice(0, cut).trimEnd()}${suffix}`.slice(0, maxChars);
}

/**
 * Dikte transkriptindeki konuşma dolgularını ("ııı", "eee", "um", "uh", virgüllü "yani,/hani,/şey,")
 * temizler ve noktalama öncesi fazla boşlukları düzeltir.
 */
export function cleanDictationText(
  raw: string,
  options: { removeFillerWords?: boolean } = {}
): string {
  const removeFillerWords = options.removeFillerWords ?? true;
  let text = raw.replace(/\s+/g, ' ').trim();
  if (!text || !removeFillerWords) return text;

  // Baştaki duraksama kelimeleri / ses uzatmaları (Türkçe I/ı dönüşümü için [Iı] açık yazılır).
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text
      .replace(/^(?:[Iı]{2,}|[Ee]{2,}|[Aa]{2,}|um+|uh+|er+|ah+|şey|hani|yani)(?:[,\s]+|$)/iu, '')
      .trim();
    if (next === text) break;
    text = next;
  }

  // Tümcedeki tekil uzatma sesleri ve virgüllü tereddüt kelimeleri
  text = text
    .replace(/(^|\s)(?:[Iı]{2,}|[Ee]{3,}|[Aa]{3,}|um+|uh+)(?=$|[\s,.!?])/giu, '$1')
    .replace(/(^|[\s,.!?])(?:şey|hani|yani),+/giu, '$1');

  text = text
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/^[,\s]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return text;
}
