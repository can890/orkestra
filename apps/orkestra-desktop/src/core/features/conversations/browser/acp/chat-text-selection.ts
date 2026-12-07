import type React from 'react';

// Sohbet mesajlarinda tarayici standardi 2 / 3 / 4 tikla metin secimi, sag tikta secim koruma
// ve yumusak sarilmis satirlarin (Prose) kirik satir sonu olmadan temiz kopyalanmasi.

const INTERACTIVE_SELECTOR =
  'input, textarea, [contenteditable="true"], button, a[href], [role="button"], [role="menuitem"], select, summary';

const BLOCK_SELECTOR = '[data-selectable-block], p, li, pre, blockquote, h1, h2, h3, h4, h5, h6';
const MESSAGE_BODY_SELECTOR =
  '[data-chat-message-body], [data-unit-id], [data-message-id], [data-testid="chat-message"], article';

const MULTI_CLICK_WINDOW_MS = 520;
const MULTI_CLICK_MAX_DISTANCE_PX = 14;

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const INNER_APOSTROPHE_RE = /['’]/;
const INNER_NUMBER_SEP_RE = /[.,:/\-–]/;

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

/** Secime dahil edilmemesi gereken gizli, dekoratif veya dugme ogelerini ayiklar. */
function isUnselectableElement(
  el: Element | null,
  boundary: Element,
  cache: WeakMap<Element, boolean>
): boolean {
  let curr: Element | null = el;
  const visited: Element[] = [];
  let unselectable = false;

  while (curr && curr !== boundary.parentElement) {
    const cached = cache.get(curr);
    if (cached !== undefined) {
      unselectable = cached;
      break;
    }
    visited.push(curr);
    if (curr instanceof HTMLElement) {
      if (
        curr.hidden ||
        curr.getAttribute('aria-hidden') === 'true' ||
        curr.tagName === 'BUTTON' ||
        curr.tagName === 'SVG' ||
        curr.tagName === 'STYLE' ||
        curr.tagName === 'SCRIPT' ||
        curr.tagName === 'NOSCRIPT'
      ) {
        unselectable = true;
        break;
      }
      const userSelect = curr.style.userSelect || window.getComputedStyle(curr).userSelect;
      if (userSelect === 'none') {
        unselectable = true;
        break;
      }
    }
    if (curr === boundary) break;
    curr = curr.parentElement;
  }

  for (const item of visited) {
    cache.set(item, unselectable);
  }
  return unselectable;
}

function collectSelectableTextNodes(container: Element): Text[] {
  const nodes: Text[] = [];
  const cache = new WeakMap<Element, boolean>();
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || node.nodeValue.length === 0) return NodeFilter.FILTER_REJECT;
      if (isUnselectableElement(node.parentElement, container, cache)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let current = walker.nextNode();
  while (current) {
    nodes.push(current as Text);
    current = walker.nextNode();
  }
  return nodes;
}

/** Verilen kapsayici icindeki tum secilebilir metni secer ve secili metni doner. */
export function selectSelectableContents(container: Element): string {
  const nodes = collectSelectableTextNodes(container);
  if (nodes.length === 0) return '';
  const first = nodes[0]!;
  const last = nodes[nodes.length - 1]!;
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.length);
  const selection = window.getSelection();
  if (!selection) return '';
  selection.removeAllRanges();
  selection.addRange(range);
  return extractCleanSelectionText(selection);
}

type CaretPoint = { node: Node; offset: number };

function caretPointFromClient(clientX: number, clientY: number): CaretPoint | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === 'function') {
    const r = doc.caretRangeFromPoint(clientX, clientY);
    if (r) return { node: r.startContainer, offset: r.startOffset };
  }
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY);
    if (pos) return { node: pos.offsetNode, offset: pos.offset };
  }
  return null;
}

/** Metin icinde verilen indeksin etrafindaki Turkce Unicode kelime sinirlarini bulur. */
export function findWordBounds(text: string, rawIndex: number): [number, number] | null {
  if (!text) return null;
  let index = Math.max(0, Math.min(rawIndex, text.length - 1));

  // Imlec kelimenin hemen sag kenarindaysa bir karakter sola bak.
  if (!WORD_CHAR_RE.test(text[index] ?? '') && index > 0 && WORD_CHAR_RE.test(text[index - 1]!)) {
    index -= 1;
  }

  const ch = text[index] ?? '';
  if (!WORD_CHAR_RE.test(ch)) {
    // Bosluk veya noktalama ustunde cift tik: yalnizca ayni karakter grubunu sec.
    if (/\s/.test(ch)) {
      let s = index;
      let e = index + 1;
      while (s > 0 && /\s/.test(text[s - 1]!)) s -= 1;
      while (e < text.length && /\s/.test(text[e]!)) e += 1;
      return [s, e];
    }
    return [index, index + 1];
  }

  const isPartOfWord = (pos: number): boolean => {
    const c = text[pos];
    if (!c) return false;
    if (WORD_CHAR_RE.test(c)) return true;
    const prev = text[pos - 1] ?? '';
    const next = text[pos + 1] ?? '';
    // Turkce kesme isaretli ekler (GitHub'dan, Mac'te, 14.30'da) tek kelime sayilir.
    if (INNER_APOSTROPHE_RE.test(c) && WORD_CHAR_RE.test(prev) && WORD_CHAR_RE.test(next)) {
      return true;
    }
    // Sayi icindeki nokta/virgul/iki nokta/tire (150.000, 14.30, 7-8) tek kelime sayilir.
    if (INNER_NUMBER_SEP_RE.test(c) && /\d/.test(prev) && /\d/.test(next)) {
      return true;
    }
    return false;
  };

  let start = index;
  let end = index + 1;
  while (start > 0 && isPartOfWord(start - 1)) start -= 1;
  while (end < text.length && isPartOfWord(end)) end += 1;
  return [start, end];
}

function selectWordAtPoint(container: Element, clientX: number, clientY: number): boolean {
  const nodes = collectSelectableTextNodes(container);
  if (nodes.length === 0) return false;

  const caret = caretPointFromClient(clientX, clientY);
  let targetNode: Text | null = null;
  let targetOffset = 0;

  if (caret && caret.node.nodeType === Node.TEXT_NODE && container.contains(caret.node)) {
    const idx = nodes.indexOf(caret.node as Text);
    if (idx >= 0) {
      targetNode = caret.node as Text;
      targetOffset = caret.offset;
    }
  }

  // Caret span disindaki 1-2 px bosluga dustuyse koordinata en yakin metin dugumunu bul.
  if (!targetNode) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      const r = document.createRange();
      r.selectNodeContents(node);
      const rect = r.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const dx =
        clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
      const dy =
        clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
      const dist = dx + dy * 4;
      if (dist < bestDist) {
        bestDist = dist;
        targetNode = node;
        targetOffset = clientX <= rect.left ? 0 : node.length;
      }
    }
    if (!targetNode || bestDist > 48) return false;
  }

  // Satirdaki tum metin dugumlerini tek dizide birlestir (kalin/normal span sinirini asar).
  let combined = '';
  const spans: Array<{ node: Text; start: number; end: number }> = [];
  let absoluteIndex = 0;
  for (const node of nodes) {
    const start = combined.length;
    const val = node.nodeValue ?? '';
    combined += val;
    const end = combined.length;
    spans.push({ node, start, end });
    if (node === targetNode) {
      absoluteIndex = start + Math.min(targetOffset, val.length);
    }
  }

  const bounds = findWordBounds(combined, absoluteIndex);
  if (!bounds) return false;
  const [wordStart, wordEnd] = bounds;

  const startSpan = spans.find((s) => wordStart >= s.start && wordStart < s.end);
  const endSpan = spans.find((s) => wordEnd > s.start && wordEnd <= s.end);
  if (!startSpan || !endSpan) return false;

  const range = document.createRange();
  range.setStart(startSpan.node, wordStart - startSpan.start);
  range.setEnd(endSpan.node, wordEnd - endSpan.start);
  const selection = window.getSelection();
  if (!selection) return false;
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

/**
 * Secili metni Prose satir kirilimlari olmadan temizce cikarir:
 * - Ayni duz metin blogu (prose) icindeki yumusak sarilmis satirlar tek boslukla birlesir.
 * - Farkli paragraflar/bloklar arasi satir sonu korunur.
 * - Kod bloklarindaki satir sonlari oldugu gibi korunur.
 */
export function extractCleanSelectionText(selection: Selection | null): string {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return '';
  const range = selection.getRangeAt(0);
  const ancestorEl =
    range.commonAncestorContainer instanceof Element
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;

  const root =
    ancestorEl?.closest('[data-chat-message-body]') ??
    ancestorEl?.closest('[data-chat-surface]') ??
    ancestorEl;

  if (!root || !root.querySelector('[data-selectable-line]')) {
    return selection.toString();
  }

  const textNodes = collectSelectableTextNodes(root);
  type Piece = { block: Element | null; blockKind: string; line: Element | null; text: string };
  const pieces: Piece[] = [];

  for (const node of textNodes) {
    let intersects = false;
    try {
      intersects = range.intersectsNode(node);
    } catch {
      intersects = false;
    }
    if (!intersects) continue;

    let start = 0;
    let end = node.length;
    if (node === range.startContainer) start = range.startOffset;
    if (node === range.endContainer) end = range.endOffset;
    if (end <= start) continue;

    const slice = (node.nodeValue ?? '').slice(start, end);
    if (!slice) continue;

    const parent = node.parentElement;
    const block = parent?.closest('[data-selectable-block]') ?? null;
    const blockKind = block?.getAttribute('data-selectable-block') ?? 'other';
    const line = parent?.closest('[data-selectable-line]') ?? null;
    pieces.push({ block, blockKind, line, text: slice });
  }

  if (pieces.length === 0) return selection.toString();

  let out = '';
  let prevBlock: Element | null | undefined;
  let prevLine: Element | null | undefined;

  for (const piece of pieces) {
    if (prevBlock !== undefined) {
      if (piece.block !== prevBlock) {
        out = out.replace(/[ \t]+$/, '');
        out += '\n\n';
      } else if (piece.blockKind === 'prose' && piece.line !== prevLine) {
        // Ayni paragraf icinde satir sonu sarilmasi: iki kelimeyi yapistirmadan tek boslukla birlestir.
        const endsWithSpace = /\s$/.test(out);
        const startsWithSpace = /^\s/.test(piece.text);
        if (!endsWithSpace && !startsWithSpace) {
          out += ' ';
        }
      } else if (piece.blockKind !== 'prose' && piece.line !== prevLine) {
        out += '\n';
      }
    }
    out += piece.text;
    prevBlock = piece.block;
    prevLine = piece.line;
  }

  return out;
}

/** Verilen kapsayici icindeki tum secilebilir metni Prose satirlari temizlenmis halde dondurur. */
export function extractCleanElementText(container: Element): string {
  if (!container.querySelector('[data-selectable-line]')) {
    return (
      container instanceof HTMLElement ? container.innerText : (container.textContent ?? '')
    ).trim();
  }
  const blocks = Array.from(container.querySelectorAll('[data-selectable-block]'));
  if (blocks.length === 0) {
    return (
      container instanceof HTMLElement ? container.innerText : (container.textContent ?? '')
    ).trim();
  }
  const blockTexts: string[] = [];
  for (const block of blocks) {
    const kind = block.getAttribute('data-selectable-block') ?? 'prose';
    const nodes = collectSelectableTextNodes(block);
    if (nodes.length === 0) continue;
    let text = '';
    let prevLine: Element | null | undefined;
    for (const node of nodes) {
      const val = node.nodeValue ?? '';
      if (!val) continue;
      const line = node.parentElement?.closest('[data-selectable-line]') ?? null;
      if (prevLine !== undefined && line !== prevLine) {
        if (kind === 'prose') {
          if (!/\s$/.test(text) && !/^\s/.test(val)) text += ' ';
        } else {
          text += '\n';
        }
      }
      text += val;
      prevLine = line;
    }
    const trimmed = text.trim();
    if (trimmed) blockTexts.push(trimmed);
  }
  return blockTexts.join('\n\n').trim();
}

export function createChatSelectionHandlers() {
  let lastClickTime = 0;
  let lastClickX = 0;
  let lastClickY = 0;
  let clickCount = 0;

  const onMouseDown = (event: React.MouseEvent) => {
    const target = toElement(event.target);
    if (!target) return;
    if (target.closest('input, textarea, [contenteditable="true"]')) return;

    // Sag tiklandiginda (button === 2) mevcut secimi macOS/Chromium'un bozmasini onle.
    if (event.button === 2) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        event.preventDefault();
      }
      return;
    }

    if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (target.closest(INTERACTIVE_SELECTOR)) return;

    const messageBody = target.closest(MESSAGE_BODY_SELECTOR);
    if (!messageBody) {
      clickCount = 0;
      return;
    }

    const now = Date.now();
    const withinWindow = now - lastClickTime <= MULTI_CLICK_WINDOW_MS;
    const withinRadius =
      Math.hypot(event.clientX - lastClickX, event.clientY - lastClickY) <=
      MULTI_CLICK_MAX_DISTANCE_PX;

    if (withinWindow && withinRadius) {
      clickCount = clickCount >= 4 ? 1 : clickCount + 1;
    } else {
      clickCount = event.detail >= 2 ? Math.min(4, event.detail) : 1;
    }
    lastClickTime = now;
    lastClickX = event.clientX;
    lastClickY = event.clientY;

    if (clickCount === 1) {
      // Tek tik: tarayicinin dogal surukleyerek secme davranisi bozulmadan calisir.
      return;
    }

    if (clickCount === 2) {
      const line =
        target.closest('[data-selectable-line]') ?? target.closest(BLOCK_SELECTOR) ?? messageBody;
      if (selectWordAtPoint(line, event.clientX, event.clientY)) {
        event.preventDefault();
      }
      return;
    }

    if (clickCount === 3) {
      const block = target.closest(BLOCK_SELECTOR) ?? messageBody;
      event.preventDefault();
      selectSelectableContents(block);
      return;
    }

    // 4 tik: tum mesaj govdesini sec.
    event.preventDefault();
    selectSelectableContents(messageBody);
  };

  const onCopy = (event: React.ClipboardEvent) => {
    const target = toElement(event.target);
    if (target?.closest('input, textarea, [contenteditable="true"]')) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const anchorEl =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement;
    if (!anchorEl?.closest('[data-chat-message-body]')) return;

    const cleaned = extractCleanSelectionText(selection);
    if (!cleaned) return;
    event.clipboardData.setData('text/plain', cleaned);
    event.preventDefault();
  };

  return { onMouseDown, onCopy };
}
