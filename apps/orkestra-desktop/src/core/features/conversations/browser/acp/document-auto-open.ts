// Tur bitince ajanın teslim ettiği belgeyi (Markdown, metin, HTML, CSV, ofis) sohbetin yanındaki
// bölmede kendiliğinden açmak için saf seçim mantığı; Claude uygulamasındaki yan panel gibi.
// Belge bağlantılarının çıkarımı (chat-ui `artifactReferences`) dışarıdan verilir; böylece bu dosya
// arayüz paketlerini içe aktarmadan test edilir.

export type AutoOpenTurnItem = {
  kind: string;
  role?: string;
  text?: string;
};

export type AutoOpenTurn = {
  id: string;
  items: readonly AutoOpenTurnItem[];
  outcome?: { kind: string };
};

export type DocumentLink = { uri: string; name: string; mimeType?: string };

/**
 * Turun asistan mesajlarında açıkça bağlantısı verilen belgelerden en sonuncusunu döner.
 * İptal edilen, hatayla ya da kesintiyle biten turlar ve belge bağlantısı olmayan turlar için null.
 */
export function documentToAutoOpen(
  turn: AutoOpenTurn | null | undefined,
  documentLinks: (text: string) => readonly DocumentLink[]
): DocumentLink | null {
  if (!turn) return null;
  if (turn.outcome && turn.outcome.kind !== 'done') return null;
  for (let index = turn.items.length - 1; index >= 0; index--) {
    const item = turn.items[index]!;
    if (item.kind !== 'message' || item.role !== 'assistant' || !item.text) continue;
    const links = documentLinks(item.text);
    if (links.length > 0) return links[links.length - 1]!;
  }
  return null;
}

/** Görüntülenen turlar ile etkin turdan az önce biten turu seçer. */
export function latestTurn<T>(
  displayTurns: readonly T[],
  activeTurn: T | null | undefined
): T | null {
  return activeTurn ?? displayTurns[displayTurns.length - 1] ?? null;
}

const MAX_TURNS_PER_CONVERSATION = 64;

/**
 * Her tur için en çok bir kez otomatik açma: sohbet paneli yeniden bağlansa ya da çalışma durumu
 * aynı turda iki kez kapansa bile aynı belge yeniden açılmaz.
 */
export class AutoOpenLedger {
  private readonly turns = new Map<string, string[]>();

  /** Bu tur için ilk istekse true döner ve turu işaretler. */
  claim(conversationId: string, turnId: string): boolean {
    const seen = this.turns.get(conversationId) ?? [];
    if (seen.includes(turnId)) return false;
    seen.push(turnId);
    if (seen.length > MAX_TURNS_PER_CONVERSATION) seen.shift();
    this.turns.set(conversationId, seen);
    return true;
  }
}

export const documentAutoOpenLedger = new AutoOpenLedger();
