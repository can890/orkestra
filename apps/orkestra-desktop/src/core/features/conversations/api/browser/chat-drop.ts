export const COMPOSER_DROP_ZONE_ATTR = 'data-composer-drop-zone';
export const COMPOSER_DRAG_OVER_ATTR = 'data-chat-drag-over';
export const ATTACH_CHAT_CONTEXT_EVENT = 'sovra:attach-chat-context';

export interface AttachedChatRef {
  projectId: string;
  taskId: string;
  title: string;
}

export interface AttachChatContextEventDetail extends AttachedChatRef {
  targetConversationId: string;
}

/**
 * Verilen noktanın altında bir sohbet composer bırakma bölgesi varsa o elemanı döndürür.
 */
export function findComposerDropZoneAt(point: { x: number; y: number }): HTMLElement | null {
  if (typeof document === 'undefined' || !document.elementsFromPoint) return null;
  const elements = document.elementsFromPoint(point.x, point.y);
  for (const el of elements) {
    if (el instanceof HTMLElement) {
      const zone = el.closest<HTMLElement>(`[${COMPOSER_DROP_ZONE_ATTR}]`);
      if (zone) return zone;
    }
  }
  return null;
}

export function clearComposerDropHighlights(): void {
  if (typeof document === 'undefined') return;
  for (const el of document.querySelectorAll<HTMLElement>(`[${COMPOSER_DRAG_OVER_ATTR}]`)) {
    el.removeAttribute(COMPOSER_DRAG_OVER_ATTR);
  }
}
