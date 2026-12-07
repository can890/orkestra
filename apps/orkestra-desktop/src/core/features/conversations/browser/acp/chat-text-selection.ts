// Sohbet mesajlarinda dogal coklu tik secimi:
// - 1 tik: normal tek tik / surukleyerek serbest secim (dokunulmaz)
// - 2 tik: tiklanan tam Turkce kelime (kalin/normal parca sinirinda da eksiksiz)
// - 3 tik: tiklanan noktanin icinde bulundugu cumle (onceki noktadan en son noktaya kadar; kodda satir)
// - 4 tik (ve uzeri): tiklanan paragraf / madde / kod blogu (asla tum sayfayi/mesaji secmez)
// Ayrica sag tikta mevcut secimi korur ve Prose satir kirilimlari olmadan temiz kopyalar.

const INTERACTIVE_SELECTOR =
  'input, textarea, [contenteditable="true"], button, a[href], [role="button"], [role="menuitem"], select, summary';

const BLOCK_SELECTOR =
  'td, th, [data-selectable-block], p, li, pre, blockquote, h1, h2, h3, h4, h5, h6';
const MESSAGE_BODY_SELECTOR =
  '[data-chat-message-body], [data-unit-id], [data-message-id], [data-testid="chat-message"], article';

const MULTI_CLICK_WINDOW_MS = 550;
const MULTI_CLICK_MAX_DISTANCE_PX = 16;

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const INNER_APOSTROPHE_RE = /['’]/;
const INNER_NUMBER_SEP_RE = /[.,:/\-–]/;
const SENTENCE_TERMINAL_RE = /[.!?…]/;
const TURKISH_ABBREV_RE =
  /(?:^|[\s(])(?:dr|prof|doç|vb|vs|örn|sn|dk|sa|st|no|sf|yy|av|mah|cad|sok|apt)\.$/iu;
const ORDINAL_NUMBER_RE = /(?:^|\s)\d{1,3}\.$/;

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

type TextSegment = {
  node: Text;
  start: number;
  end: number;
  line: Element | null;
  rect: DOMRect;
  boxRect: DOMRect;
};

type BlockTextMap = {
  text: string;
  segments: TextSegment[];
};

const LEADING_PUNCT_NO_SPACE_RE = /^[.,;:!?…)\]}'"”’]/;
const TRAILING_OPEN_NO_SPACE_RE = /[([{"'“‘]$/;

function getNodeRect(node: Text): DOMRect {
  const r = document.createRange();
  r.selectNodeContents(node);
  return r.getBoundingClientRect();
}

/** Satir ici kod/etiket ciplerinde padding'in yapay bosluk sanilmamasi icin parca kutusunu okur. */
function getFragmentBoxRect(node: Text, textRect: DOMRect): DOMRect {
  const parent = node.parentElement;
  if (parent && parent.parentElement?.hasAttribute('data-selectable-line')) {
    const r = parent.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) return r;
  }
  return textRect;
}

function getCharRect(node: Text, offset: number): DOMRect {
  const safe = Math.max(0, Math.min(offset, Math.max(0, node.length - 1)));
  const r = document.createRange();
  r.setStart(node, safe);
  r.setEnd(node, Math.min(node.length, safe + 1));
  return r.getBoundingClientRect();
}

/**
 * Bir paragraf/blok icindeki tum gorunur metin dugumlerini mantiksal tek dizide haritalar.
 * Prose satir sarilmalarini ve piksel bosluklarini (gapBefore) sanal boslukla korur;
 * boylece iki ayri span'daki kelimeler asla yapismaz ve cumleler satir asarak secilir.
 */
function buildBlockTextMap(container: Element): BlockTextMap {
  const nodes = collectSelectableTextNodes(container);
  let text = '';
  const segments: TextSegment[] = [];
  let prevLine: Element | null | undefined;
  let prevBoxRect: DOMRect | null = null;

  for (const node of nodes) {
    const val = node.nodeValue ?? '';
    if (!val) continue;
    const line = node.parentElement?.closest('[data-selectable-line]') ?? null;
    const rect = getNodeRect(node);
    const boxRect = getFragmentBoxRect(node, rect);

    if (segments.length > 0) {
      const endsWithSpace = /\s$/.test(text);
      const startsWithSpace = /^\s/.test(val);
      const crossedLine = prevLine !== undefined && line !== prevLine;
      const visualGap =
        !crossedLine &&
        prevBoxRect !== null &&
        boxRect.width > 0 &&
        prevBoxRect.width > 0 &&
        boxRect.left - prevBoxRect.right > 1.5;
      const allowVirtualSpace =
        crossedLine ||
        (visualGap &&
          !LEADING_PUNCT_NO_SPACE_RE.test(val) &&
          !TRAILING_OPEN_NO_SPACE_RE.test(text));

      if (!endsWithSpace && !startsWithSpace && allowVirtualSpace) {
        text += ' ';
      }
    }

    const start = text.length;
    text += val;
    const end = text.length;
    segments.push({ node, start, end, line, rect, boxRect });
    prevLine = line;
    prevBoxRect = boxRect;
  }

  return { text, segments };
}

function applyMappedRange(map: BlockTextMap, rawStart: number, rawEnd: number): Range | null {
  if (map.segments.length === 0) return null;
  let start = Math.max(0, Math.min(rawStart, map.text.length));
  let end = Math.max(start, Math.min(rawEnd, map.text.length));
  if (end <= start) return null;

  // Sanal bosluklara denk gelen sinirlari gercek metin dugumlerine oturt.
  let startSeg = map.segments.find((s) => start >= s.start && start < s.end);
  if (!startSeg) {
    startSeg = map.segments.find((s) => s.start >= start && s.start < end);
    if (!startSeg) return null;
    start = startSeg.start;
  }

  let endSeg: TextSegment | undefined;
  for (let i = map.segments.length - 1; i >= 0; i -= 1) {
    const seg = map.segments[i]!;
    if (end > seg.start && end <= seg.end) {
      endSeg = seg;
      break;
    }
    if (seg.end <= end && seg.end > start) {
      endSeg = seg;
      end = seg.end;
      break;
    }
  }
  if (!endSeg) return null;

  const range = document.createRange();
  range.setStart(startSeg.node, Math.max(0, start - startSeg.start));
  range.setEnd(endSeg.node, Math.max(0, end - endSeg.start));
  const selection = window.getSelection();
  if (!selection) return null;
  selection.removeAllRanges();
  selection.addRange(range);
  return range.cloneRange();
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

/** Verilen Text dugumu icinde clientX koordinatina en yakin karakter indeksini ikili aramayla bulur. */
function findCharOffsetInTextNode(node: Text, clientX: number): number {
  const len = node.length;
  if (len <= 1) return 0;

  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = getCharRect(node, mid);
    if (rect.width === 0) {
      lo = mid + 1;
      continue;
    }
    if (clientX < rect.left) {
      hi = mid;
    } else if (clientX > rect.right) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }

  let bestIdx = lo;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = Math.max(0, lo - 1); i <= Math.min(len - 1, lo + 1); i += 1) {
    const rect = getCharRect(node, i);
    const center = (rect.left + rect.right) / 2;
    const dist = Math.abs(clientX - center);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

type BlockHit = {
  index: number;
  dx: number;
  dy: number;
  node: Text;
};

/**
 * Tiklanan (clientX, clientY) noktasinin blok haritasindaki tam karakter indeksini bulur.
 * position: absolute + translateY(-50%) Prose parcalarinda da milimetrik isabet verir.
 */
function hitTestBlockCharIndex(
  map: BlockTextMap,
  clientX: number,
  clientY: number
): BlockHit | null {
  if (map.segments.length === 0) return null;

  const caret = caretPointFromClient(clientX, clientY);
  if (caret && caret.node.nodeType === Node.TEXT_NODE) {
    const seg = map.segments.find((s) => s.node === caret.node);
    if (seg) {
      const localOff = Math.max(0, Math.min(caret.offset, Math.max(0, seg.node.length - 1)));
      const charRect = getCharRect(seg.node, localOff);
      const dx =
        clientX < charRect.left
          ? charRect.left - clientX
          : clientX > charRect.right
            ? clientX - charRect.right
            : 0;
      const dy =
        clientY < charRect.top
          ? charRect.top - clientY
          : clientY > charRect.bottom
            ? clientY - charRect.bottom
            : 0;
      if (dx <= 16 && dy <= 18) {
        return {
          index: seg.start + Math.min(caret.offset, seg.node.length),
          dx,
          dy,
          node: seg.node,
        };
      }
    }
  }

  let bestSeg: TextSegment | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestDx = Number.POSITIVE_INFINITY;
  let bestDy = Number.POSITIVE_INFINITY;

  for (const seg of map.segments) {
    const rect = seg.boxRect;
    if (rect.width === 0 && rect.height === 0) continue;
    const dx =
      clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    const dy =
      clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const score = dy * 12 + dx;
    if (score < bestScore) {
      bestScore = score;
      bestSeg = seg;
      bestDx = dx;
      bestDy = dy;
    }
  }

  if (!bestSeg || bestDy > 28) return null;
  const localOffset = findCharOffsetInTextNode(bestSeg.node, clientX);
  return {
    index: bestSeg.start + localOffset,
    dx: bestDx,
    dy: bestDy,
    node: bestSeg.node,
  };
}

/** Metin icinde verilen indeksin etrafindaki Turkce Unicode kelime sinirlarini bulur. */
export function findWordBounds(text: string, rawIndex: number): [number, number] | null {
  if (!text) return null;
  let index = Math.max(0, Math.min(rawIndex, text.length - 1));

  if (!WORD_CHAR_RE.test(text[index] ?? '') && index > 0 && WORD_CHAR_RE.test(text[index - 1]!)) {
    index -= 1;
  }

  const ch = text[index] ?? '';
  if (!WORD_CHAR_RE.test(ch)) {
    if (/\s/.test(ch)) {
      if (index + 1 < text.length && WORD_CHAR_RE.test(text[index + 1]!)) {
        index += 1;
      } else if (index > 0 && WORD_CHAR_RE.test(text[index - 1]!)) {
        index -= 1;
      } else {
        let s = index;
        let e = index + 1;
        while (s > 0 && /\s/.test(text[s - 1]!)) s -= 1;
        while (e < text.length && /\s/.test(text[e]!)) e += 1;
        return [s, e];
      }
    } else {
      return [index, index + 1];
    }
  }

  const isPartOfWord = (pos: number): boolean => {
    const c = text[pos];
    if (!c) return false;
    if (WORD_CHAR_RE.test(c)) return true;
    const prev = text[pos - 1] ?? '';
    const next = text[pos + 1] ?? '';
    if (INNER_APOSTROPHE_RE.test(c) && WORD_CHAR_RE.test(prev) && WORD_CHAR_RE.test(next)) {
      return true;
    }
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

/** Verilen indeksteki noktalama karakterinin gercek bir cumle bitisi olup olmadigini belirler. */
function isSentenceTerminator(text: string, pos: number): boolean {
  const ch = text[pos];
  if (!ch || !SENTENCE_TERMINAL_RE.test(ch)) return false;

  const next = text[pos + 1] ?? '';
  if (SENTENCE_TERMINAL_RE.test(next)) return false;

  let lookahead = pos + 1;
  while (lookahead < text.length && /["'”’)\]]/.test(text[lookahead]!)) {
    lookahead += 1;
  }
  const after = text[lookahead] ?? '';
  if (after !== '' && !/\s/.test(after)) {
    return false;
  }

  if (ch === '.') {
    const prefix = text.slice(Math.max(0, pos - 12), pos + 1);
    if (TURKISH_ABBREV_RE.test(prefix)) return false;
    // "1. Madde", "2. Adim" gibi sira numaralarindaki nokta cumle bitisi degildir.
    if (ORDINAL_NUMBER_RE.test(prefix)) return false;
  }

  return true;
}

/**
 * Verilen karakter indeksinin icinde bulundugu cumlenin sinirlarini (onceki noktadan
 * sonraki en son noktaya kadar, bitis noktasi dahil) dondurur.
 */
export function findSentenceBounds(text: string, rawIndex: number): [number, number] | null {
  if (!text.trim()) return null;
  const len = text.length;
  let index = Math.max(0, Math.min(rawIndex, len - 1));

  if (isSentenceTerminator(text, index) && index > 0) {
    index -= 1;
  }

  let start = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (isSentenceTerminator(text, i)) {
      let s = i + 1;
      while (s < len && /["'”’)\]]/.test(text[s]!)) s += 1;
      while (s < len && /\s/.test(text[s]!)) s += 1;
      start = s;
      break;
    }
  }
  while (start < len && /\s/.test(text[start]!)) start += 1;

  let end = len;
  for (let i = index; i < len; i += 1) {
    if (isSentenceTerminator(text, i)) {
      let e = i + 1;
      while (e < len && /["'”’)\]]/.test(text[e]!)) e += 1;
      end = e;
      break;
    }
  }
  while (end > start && /\s/.test(text[end - 1]!)) end -= 1;

  if (end <= start) return null;
  return [start, end];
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
  type Piece = {
    block: Element | null;
    blockKind: string;
    line: Element | null;
    text: string;
    rect: DOMRect;
  };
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
    const textRect = getNodeRect(node);
    pieces.push({
      block,
      blockKind,
      line,
      text: slice,
      rect: getFragmentBoxRect(node, textRect),
    });
  }

  if (pieces.length === 0) return selection.toString();

  let out = '';
  let prevPiece: Piece | undefined;

  for (const piece of pieces) {
    if (prevPiece) {
      if (piece.block !== prevPiece.block) {
        out = out.replace(/[ \t]+$/, '');
        out += '\n\n';
      } else if (piece.blockKind === 'prose') {
        const crossedLine = piece.line !== prevPiece.line;
        const visualGap =
          !crossedLine &&
          piece.rect.width > 0 &&
          prevPiece.rect.width > 0 &&
          piece.rect.left - prevPiece.rect.right > 1.5;
        const allowVirtualSpace =
          crossedLine ||
          (visualGap &&
            !LEADING_PUNCT_NO_SPACE_RE.test(piece.text) &&
            !TRAILING_OPEN_NO_SPACE_RE.test(out));
        if (allowVirtualSpace && !/\s$/.test(out) && !/^\s/.test(piece.text)) {
          out += ' ';
        }
      } else if (piece.line !== prevPiece.line) {
        out += '\n';
      }
    }
    out += piece.text;
    prevPiece = piece;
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
    if (kind === 'prose') {
      const map = buildBlockTextMap(block);
      const trimmed = map.text.trim();
      if (trimmed) blockTexts.push(trimmed);
      continue;
    }
    const nodes = collectSelectableTextNodes(block);
    if (nodes.length === 0) continue;
    let text = '';
    let prevLine: Element | null | undefined;
    for (const node of nodes) {
      const val = node.nodeValue ?? '';
      if (!val) continue;
      const line = node.parentElement?.closest('[data-selectable-line]') ?? null;
      if (prevLine !== undefined && line !== prevLine) {
        text += '\n';
      }
      text += val;
      prevLine = line;
    }
    const trimmed = text.trim();
    if (trimmed) blockTexts.push(trimmed);
  }
  return blockTexts.join('\n\n').trim();
}

/**
 * Verilen sohbet kok ogesine dogrudan yerel (native) DOM capture dinleyicileri baglar.
 * SolidJS/React siniri fark etmeksizin gercek Chromium fare olaylarinda calisir.
 */
export function attachChatSelectionListeners(rootEl: HTMLElement): () => void {
  let lastClickTime = 0;
  let lastClickX = 0;
  let lastClickY = 0;
  let clickCount = 0;
  let lockedRange: Range | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;

  const clearLock = () => {
    lockedRange = null;
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
    }
  };

  const restoreRange = (range: Range) => {
    const sel = window.getSelection();
    if (!sel) return;
    sel.removeAllRanges();
    sel.addRange(range.cloneRange());
  };

  const armLock = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    lockedRange = sel.getRangeAt(0).cloneRange();
    if (releaseTimer !== null) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
    }
  };

  const scheduleLockReleaseAfterMouseUp = () => {
    const captured = lockedRange;
    if (!captured) return;
    const ensureIntact = () => {
      if (lockedRange !== captured) return;
      const current = window.getSelection();
      if (current && (current.isCollapsed || current.rangeCount === 0)) {
        restoreRange(captured);
      }
    };
    queueMicrotask(ensureIntact);
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    // Fare tusu birakildiktan sonra Blink'in HandleMouseReleaseEvent adimi tamamlanana kadar koru.
    releaseTimer = setTimeout(() => {
      ensureIntact();
      if (lockedRange === captured) lockedRange = null;
      releaseTimer = null;
    }, 40);
  };

  const onMouseDown = (event: MouseEvent) => {
    const target = toElement(event.target);
    if (!target) return;
    if (target.closest('input, textarea, [contenteditable="true"]')) {
      clearLock();
      return;
    }

    // Sag tik (button === 2): mevcut metin secimini koru.
    if (event.button === 2) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        event.preventDefault();
        armLock();
      }
      return;
    }

    if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
      clearLock();
      return;
    }
    if (target.closest(INTERACTIVE_SELECTOR)) {
      clearLock();
      return;
    }

    const messageBody = target.closest(MESSAGE_BODY_SELECTOR);
    if (!messageBody) {
      clickCount = 0;
      clearLock();
      return;
    }

    const now = Date.now();
    const withinWindow = now - lastClickTime <= MULTI_CLICK_WINDOW_MS;
    const withinRadius =
      Math.hypot(event.clientX - lastClickX, event.clientY - lastClickY) <=
      MULTI_CLICK_MAX_DISTANCE_PX;

    if (withinWindow && withinRadius) {
      clickCount = Math.min(4, clickCount + 1);
    } else {
      clickCount = event.detail >= 2 ? Math.min(4, event.detail) : 1;
    }
    lastClickTime = now;
    lastClickX = event.clientX;
    lastClickY = event.clientY;

    if (clickCount === 1) {
      // Tek tik: tarayicinin dogal elle surukleyerek secme davranisi hic engellenmez.
      clearLock();
      return;
    }

    const block = target.closest(BLOCK_SELECTOR) ?? messageBody;
    const blockKind = block.getAttribute('data-selectable-block') ?? 'prose';

    // 4 tik (ve uzeri): yalnizca tiklanan paragrafi / maddeyi / kod blogunu sec.
    if (clickCount >= 4) {
      event.preventDefault();
      selectSelectableContents(block);
      armLock();
      return;
    }

    // Kod blogunda 3 tik: Shiki token <span> yerine o kod satirinin <div> kapsayicisini sec.
    const findCodeLineElement = (origin: Node | null): Element | null => {
      let curr: Element | null = toElement(origin);
      while (curr && curr !== block) {
        if (
          curr.hasAttribute('data-selectable-line') ||
          (curr.tagName === 'DIV' && !curr.querySelector('div'))
        ) {
          return curr;
        }
        curr = curr.parentElement;
      }
      return null;
    };

    if (clickCount === 3 && blockKind === 'code') {
      const directCodeLine = findCodeLineElement(target);
      if (directCodeLine && block.contains(directCodeLine)) {
        event.preventDefault();
        selectSelectableContents(directCodeLine);
        armLock();
        return;
      }
    }

    const map = buildBlockTextMap(block);
    const hit = hitTestBlockCharIndex(map, event.clientX, event.clientY);
    if (hit === null) {
      if (clickCount >= 3) {
        event.preventDefault();
        selectSelectableContents(block);
        armLock();
      }
      return;
    }

    if (clickCount === 3 && blockKind === 'code') {
      const hitCodeLine = findCodeLineElement(hit.node);
      if (hitCodeLine && block.contains(hitCodeLine)) {
        event.preventDefault();
        selectSelectableContents(hitCodeLine);
        armLock();
        return;
      }
    }

    if (clickCount === 2) {
      if (hit.dx > 36) return;
      const bounds = findWordBounds(map.text, hit.index);
      if (bounds && applyMappedRange(map, bounds[0], bounds[1])) {
        event.preventDefault();
        armLock();
      }
      return;
    }

    // 3 tik: tiklanan yerin icinde bulundugu cumle (onceki noktadan en son noktaya kadar).
    const sentenceBounds = findSentenceBounds(map.text, hit.index);
    if (sentenceBounds && applyMappedRange(map, sentenceBounds[0], sentenceBounds[1])) {
      event.preventDefault();
      armLock();
      return;
    }
    event.preventDefault();
    selectSelectableContents(block);
    armLock();
  };

  const onMouseUp = (event: MouseEvent) => {
    if (!lockedRange) return;
    if (event.button !== 0 && event.button !== 2) return;
    event.preventDefault();
    const sel = window.getSelection();
    if (event.button === 0 || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      restoreRange(lockedRange);
    }
    scheduleLockReleaseAfterMouseUp();
  };

  const onClick = (event: MouseEvent) => {
    if (!lockedRange) return;
    const sel = window.getSelection();
    if (sel && (sel.isCollapsed || sel.rangeCount === 0)) {
      restoreRange(lockedRange);
    }
    if (event.detail >= 2) {
      event.preventDefault();
    }
  };

  const onDoubleClick = (event: MouseEvent) => {
    const target = toElement(event.target);
    if (!target) return;
    if (target.closest(INTERACTIVE_SELECTOR)) return;
    if (!target.closest(MESSAGE_BODY_SELECTOR)) return;
    event.preventDefault();
    if (lockedRange) restoreRange(lockedRange);
  };

  const onCopy = (event: ClipboardEvent) => {
    const target = toElement(event.target);
    if (target?.closest('input, textarea, [contenteditable="true"]')) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const anchorEl =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : selection.anchorNode?.parentElement;
    const focusEl =
      selection.focusNode instanceof Element
        ? selection.focusNode
        : selection.focusNode?.parentElement;
    if ((!anchorEl || !rootEl.contains(anchorEl)) && (!focusEl || !rootEl.contains(focusEl))) {
      return;
    }
    if (!anchorEl?.closest(MESSAGE_BODY_SELECTOR) && !focusEl?.closest(MESSAGE_BODY_SELECTOR)) {
      return;
    }

    const cleaned = extractCleanSelectionText(selection);
    if (!cleaned || !event.clipboardData) return;
    event.clipboardData.setData('text/plain', cleaned);
    event.preventDefault();
  };

  const onKeyDown = () => {
    clearLock();
  };

  rootEl.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('mouseup', onMouseUp, true);
  rootEl.addEventListener('click', onClick, true);
  rootEl.addEventListener('dblclick', onDoubleClick, true);
  document.addEventListener('copy', onCopy, true);
  window.addEventListener('keydown', onKeyDown, true);

  return () => {
    clearLock();
    rootEl.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    rootEl.removeEventListener('click', onClick, true);
    rootEl.removeEventListener('dblclick', onDoubleClick, true);
    document.removeEventListener('copy', onCopy, true);
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
