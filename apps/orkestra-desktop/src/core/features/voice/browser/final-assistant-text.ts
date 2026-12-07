// Bir sohbet turunun sesli okunacak son asistan mesajını seçer. ACP turu tipine yapısal olarak
// bağlanır; böylece bu dosya chat-ui ya da core paketlerini içe aktarmadan test edilebilir.

export type SpeakableTurnItem = {
  kind: string;
  role?: string;
  text?: string;
};

export type SpeakableTurn = {
  id: string;
  items: readonly SpeakableTurnItem[];
  outcome?: { kind: string };
};

/**
 * İptal edilen, hatayla ya da kesintiyle biten turlar okunmaz. Tamamlanan turda en son
 * boş olmayan asistan mesajı döner (araç çağrılarından sonraki özet genellikle budur).
 */
export function finalAssistantText(turn: SpeakableTurn | null | undefined): string | null {
  if (!turn) return null;
  if (turn.outcome && turn.outcome.kind !== 'done') return null;
  for (let index = turn.items.length - 1; index >= 0; index--) {
    const item = turn.items[index];
    if (item.kind === 'message' && item.role === 'assistant' && item.text?.trim()) {
      return item.text;
    }
  }
  return null;
}

/** Görüntülenen turlar ile etkin turdan sesli okunacak son turu seçer. */
export function latestSpeakableTurn(
  displayTurns: readonly SpeakableTurn[],
  activeTurn: SpeakableTurn | null
): SpeakableTurn | null {
  return activeTurn ?? displayTurns[displayTurns.length - 1] ?? null;
}

/**
 * Bir sohbette isteğe bağlı "Son özeti dinle" komutu için en son anlamlı asistan özetini bulur.
 * Aktif tur henüz metin üretmediyse ya da iptal/hata ile bittiyse geçmiş turlarda geriye yürüyerek
 * en son verilen özeti döndürür.
 */
export function latestAssistantSummary(
  displayTurns: readonly SpeakableTurn[],
  activeTurn: SpeakableTurn | null
): { turnId: string; text: string } | null {
  const candidates: SpeakableTurn[] = [...displayTurns];
  if (activeTurn && !candidates.some((t) => t.id === activeTurn.id)) {
    candidates.push(activeTurn);
  }
  for (let index = candidates.length - 1; index >= 0; index--) {
    const turn = candidates[index];
    if (!turn) continue;
    const text = finalAssistantText(turn);
    if (text) return { turnId: turn.id, text };
  }
  return null;
}
