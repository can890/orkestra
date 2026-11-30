export interface MarkdownBlock {
  id: string;
  index: number;
  startLine: number;
  endLine: number;
  markdown: string;
  excerpt: string;
}

export interface MarkdownBlockComment {
  id: string;
  blockId: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  body: string;
  createdAt: number;
}

function summarizeBlockExcerpt(markdown: string, maxLength = 72): string {
  const cleaned = markdown
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLength) return cleaned || 'Bölüm';
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Markdown belgesini başlık, paragraf, kod bloğu, tablo ve alıntı sınırlarını koruyarak
 * satır aralığı belli yorumlanabilir bloklara böler.
 */
export function splitMarkdownIntoBlocks(content: string): MarkdownBlock[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];

  let i = 0;
  const pushBlock = (startIdx: number, endIdx: number) => {
    const slice = lines.slice(startIdx, endIdx + 1).join('\n');
    if (!slice.trim()) return;
    const index = blocks.length;
    const startLine = startIdx + 1;
    const endLine = endIdx + 1;
    blocks.push({
      id: `b-${index}-${startLine}-${endLine}`,
      index,
      startLine,
      endLine,
      markdown: slice,
      excerpt: summarizeBlockExcerpt(slice),
    });
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Çitli kod bloğu (``` veya ~~~)
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const start = i;
      i += 1;
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        i += 1;
      }
      const end = Math.min(i, lines.length - 1);
      pushBlock(start, end);
      i = end + 1;
      continue;
    }

    // ATX Başlık (`# Başlık`)
    if (/^\s*#{1,6}\s+/.test(line)) {
      pushBlock(i, i);
      i += 1;
      continue;
    }

    // Yatay ayırıcı (`---`, `***`)
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      pushBlock(i, i);
      i += 1;
      continue;
    }

    // Paragraf / liste / tablo / alıntı bloğu: boş satır veya yeni başlık/çit görene kadar topla.
    const start = i;
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (!next.trim()) break;
      if (/^\s*#{1,6}\s+/.test(next)) break;
      if (/^\s*(`{3,}|~{3,})/.test(next)) break;
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(next)) break;
      i += 1;
    }
    pushBlock(start, i - 1);
  }

  return blocks;
}

/**
 * Belge içi yorumları aktif sohbet taslağına aktarılacak net Türkçe biçime çevirir.
 */
export function formatMarkdownCommentsForAgent(
  filePath: string,
  comments: readonly MarkdownBlockComment[]
): string {
  if (comments.length === 0) return '';
  const sorted = [...comments].sort(
    (a, b) => a.startLine - b.startLine || a.createdAt - b.createdAt
  );
  const displayName = filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath;
  const lines = sorted.map((comment) => {
    const lineRange =
      comment.startLine === comment.endLine
        ? `Satır ${comment.startLine}`
        : `Satır ${comment.startLine}–${comment.endLine}`;
    return `- ${lineRange} ("${comment.excerpt}"): ${comment.body.trim()}`;
  });
  return [
    `Belge inceleme yorumları (${displayName} · ${filePath}):`,
    ...lines,
    '',
    'Lütfen bu belge yorumlarına göre ilgili bölümleri güncelle.',
  ].join('\n');
}
