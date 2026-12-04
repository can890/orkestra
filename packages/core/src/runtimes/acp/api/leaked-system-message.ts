/**
 * Antigravity / Gemini modellerinin (özellikle arka plan görevi beklerken) yanıt metnine
 * sızdırdığı iç sistem bildirim bloklarını (`user\nThe following is a <SYSTEM_MESSAGE>...`)
 * hem tek parça metinde hem canlı akış (streaming) sırasında ayıklar.
 *
 * Yalnızca kod çiti (fenced code block) dışında, satır başında başlayan gerçek sistem
 * mesajı imzalarını yakalar; normal konuşmada veya kod örneklerinde `<SYSTEM_MESSAGE>`
 * ifadesinden söz edilmesine dokunmaz.
 */

const SYSTEM_PREAMBLE = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.';
const SYSTEM_OPEN_TAG = '<SYSTEM_MESSAGE>';
const SYSTEM_CLOSE_TAG = '</SYSTEM_MESSAGE>';

const START_LINE_RE =
  /^(?:(?:user|system)[ \t]*\r?\n)?(?:The following is a <SYSTEM_MESSAGE> not actually sent by the user\.|<SYSTEM_MESSAGE>[ \t]*\r?\n(?:\[Message\][ \t]+(?:timestamp=|sender=)|The following system message was injected by\b))/;

const LEADING_WS_LINES_RE = /^(?:[ \t]*\r?\n)+/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const POSSIBLE_FENCE_PREFIX_RE = /^[ ]{0,3}(?:`{1,2}|~{1,2}|`{3,}[^\n]*|~{3,}[^\n]*)$/;

const ROLE_PREFIXES = ['user', 'system'] as const;
const POST_CLOSE_ROLES = ['model', 'assistant'] as const;

const PARTIAL_TARGETS = [
  SYSTEM_PREAMBLE,
  `${SYSTEM_OPEN_TAG}\n[Message] timestamp=`,
  `${SYSTEM_OPEN_TAG}\n[Message] sender=`,
  `${SYSTEM_OPEN_TAG}\nThe following system message was injected by`,
] as const;

type FenceState = { char: '`' | '~'; len: number } | null;

function isWordPrefix(value: string, words: readonly string[]): boolean {
  const noCr = value.endsWith('\r') ? value.slice(0, -1) : value;
  const trimmedRight = noCr.replace(/[ \t]+$/, '');
  const hasTrailingSpace = trimmedRight.length !== noCr.length;
  for (const word of words) {
    if (hasTrailingSpace) {
      if (trimmedRight === word) return true;
    } else if (word.startsWith(noCr)) {
      return true;
    }
  }
  return false;
}

function isExactWord(line: string, words: readonly string[]): boolean {
  const clean = line.replace(/[ \t]+$/, '');
  return words.includes(clean);
}

function isTargetPrefix(normalized: string): boolean {
  if (normalized.length === 0) return true;
  for (const target of PARTIAL_TARGETS) {
    if (target.startsWith(normalized)) return true;
  }
  return false;
}

function isOpenTagLine(line: string): boolean {
  return line.startsWith(SYSTEM_OPEN_TAG) && /^[ \t]*$/.test(line.slice(SYSTEM_OPEN_TAG.length));
}

/**
 * Satır başından (`rest`) itibaren bu metnin, henüz tamamlanmamış bir sistem mesajı
 * sızıntısı başlangıcının geçerli öneki olup olmadığını döndürür.
 */
function isPotentialLeakPrefix(rest: string): boolean {
  if (rest.length === 0) return true;

  const firstNl = rest.indexOf('\n');
  if (firstNl < 0) {
    const noCr = rest.endsWith('\r') ? rest.slice(0, -1) : rest;
    if (isWordPrefix(noCr, ROLE_PREFIXES)) return true;
    if (isOpenTagLine(noCr)) return true;
    return isTargetPrefix(noCr);
  }

  const firstLineRaw = rest.slice(0, firstNl);
  const firstLine = firstLineRaw.endsWith('\r') ? firstLineRaw.slice(0, -1) : firstLineRaw;
  const afterFirstLine = rest.slice(firstNl + 1);

  if (isExactWord(firstLine, ROLE_PREFIXES)) {
    const normalizedAfter = afterFirstLine.replace(/\r\n/g, '\n').replace(/\r$/, '');
    const secondNl = normalizedAfter.indexOf('\n');
    if (secondNl < 0) {
      if (isOpenTagLine(normalizedAfter)) return true;
      return isTargetPrefix(normalizedAfter);
    }
    const secondLine = normalizedAfter.slice(0, secondNl);
    if (isOpenTagLine(secondLine)) {
      const canonical = `${SYSTEM_OPEN_TAG}\n${normalizedAfter.slice(secondNl + 1)}`;
      return isTargetPrefix(canonical);
    }
    return false;
  }

  if (isOpenTagLine(firstLine)) {
    const normalizedAfter = afterFirstLine.replace(/\r\n/g, '\n').replace(/\r$/, '');
    const canonical = `${SYSTEM_OPEN_TAG}\n${normalizedAfter}`;
    return isTargetPrefix(canonical);
  }

  return false;
}

function advanceFenceForLine(fence: FenceState, lineWithoutNewline: string): FenceState {
  const clean = lineWithoutNewline.endsWith('\r')
    ? lineWithoutNewline.slice(0, -1)
    : lineWithoutNewline;
  if (!fence) {
    const match = FENCE_OPEN_RE.exec(clean);
    if (!match) return null;
    const marker = match[1]!;
    const char = marker[0] as '`' | '~';
    // CommonMark: backtick info string cannot contain backticks.
    if (char === '`' && clean.slice(match[0].length).includes('`')) return null;
    return { char, len: marker.length };
  }
  const closeRe = new RegExp(`^[ ]{0,3}${fence.char}{${fence.len},}[ \\t]*$`);
  return closeRe.test(clean) ? null : fence;
}

export interface LeakedSystemMessageFilter {
  /** Yeni gelen akış parçasını işler; güvenle gösterilebilecek metni döndürür. */
  push(chunk: string): string;
  /** Akış/adım sonlandığında bekleyen zararsız tamponu salar ve bastırılmış içeriği atar. */
  flush(): string;
  /** Filtre durumunu sıfırlar. */
  reset(): void;
}

export function createLeakedSystemMessageFilter(): LeakedSystemMessageFilter {
  let mode: 'normal' | 'suppressing' | 'post_close' = 'normal';
  let pending = '';
  let fence: FenceState = null;
  let emittedAny = false;
  let emittedEndedWithNewline = true;
  let needSeparatorAfterSuppress = false;
  let atLineStart = true;

  const emitClean = (text: string, out: string[]): void => {
    if (!text) return;
    if (needSeparatorAfterSuppress) {
      const trimmedLead = text.replace(/^(?:[ \t]*\r?\n)+/, '');
      if (!trimmedLead) return;
      if (emittedAny) {
        out.push(emittedEndedWithNewline ? '\n' : '\n\n');
      }
      needSeparatorAfterSuppress = false;
      text = trimmedLead;
    }
    out.push(text);
    emittedAny = true;
    emittedEndedWithNewline = text.endsWith('\n');
    atLineStart = text.endsWith('\n');
  };

  const consumeSuppressing = (): boolean => {
    const closeIdx = pending.indexOf(SYSTEM_CLOSE_TAG);
    if (closeIdx < 0) {
      const keep = SYSTEM_CLOSE_TAG.length - 1;
      if (pending.length > keep) {
        pending = pending.slice(-keep);
      }
      return false;
    }
    pending = pending.slice(closeIdx + SYSTEM_CLOSE_TAG.length);
    mode = 'post_close';
    needSeparatorAfterSuppress = emittedAny;
    atLineStart = true;
    return true;
  };

  const consumePostClose = (): boolean => {
    // Kapanan `</SYSTEM_MESSAGE>` ardından gelen boşluk/yeni satırları ve isteğe bağlı tek
    // `model\n` / `assistant\n` rol satırını temizle.
    pending = pending.replace(/^[ \t\r\n]+/, '');
    if (pending.length === 0) return false;

    const nl = pending.indexOf('\n');
    if (nl < 0) {
      if (isWordPrefix(pending, POST_CLOSE_ROLES)) return false;
      mode = 'normal';
      atLineStart = true;
      return true;
    }

    const firstLineRaw = pending.slice(0, nl);
    const firstLine = firstLineRaw.endsWith('\r') ? firstLineRaw.slice(0, -1) : firstLineRaw;
    if (isExactWord(firstLine, POST_CLOSE_ROLES)) {
      pending = pending.slice(nl + 1);
      pending = pending.replace(/^(?:[ \t]*\r?\n)+/, '');
    }
    mode = 'normal';
    atLineStart = true;
    return pending.length > 0;
  };

  const processPending = (out: string[]): void => {
    while (pending.length > 0) {
      if (mode === 'suppressing') {
        if (!consumeSuppressing()) return;
        continue;
      }

      if (mode === 'post_close') {
        if (!consumePostClose()) return;
        continue;
      }

      // Kod çiti içindeyken hiçbir şeyi sistem mesajı olarak bastırma; yalnızca satır bazlı
      // çit kapanışını takip et.
      if (fence !== null) {
        const nl = pending.indexOf('\n');
        if (nl < 0) {
          if (atLineStart && POSSIBLE_FENCE_PREFIX_RE.test(pending)) return;
          emitClean(pending, out);
          pending = '';
          return;
        }
        const lineText = pending.slice(0, nl);
        if (atLineStart) {
          fence = advanceFenceForLine(fence, lineText);
        }
        if (fence === null) {
          // Çit bu satırla kapandı: satır metnini sal, sondaki `\n`'ı bir sonraki satırın
          // sızıntı olup olmadığını kontrol edebilmek için `pending` başında bırak.
          emitClean(lineText, out);
          pending = pending.slice(nl);
          continue;
        }
        emitClean(pending.slice(0, nl + 1), out);
        pending = pending.slice(nl + 1);
        continue;
      }

      // Kod çiti dışındayız.
      // 1) Öndeki satır sonları / boş satırlar (`\n`, `\n\n`, `   \r\n`) varsa, bir sonraki gerçek
      //    satır sızıntı olursa bunları da temizce yutabilmek için önce sonrasına bak.
      const leadWs = LEADING_WS_LINES_RE.exec(pending);
      if (leadWs) {
        const wsLen = leadWs[0].length;
        const rest = pending.slice(wsLen);
        if (rest.length === 0) {
          // Henüz sonraki satır gelmedi; beklet.
          return;
        }
        if (START_LINE_RE.test(rest)) {
          mode = 'suppressing';
          pending = rest;
          continue;
        }
        if (isPotentialLeakPrefix(rest)) {
          return;
        }
        // Sonraki satır sızıntı değil: öndeki satır sonlarını hemen sal ve o satırdan devam et.
        emitClean(leadWs[0], out);
        pending = rest;
        atLineStart = true;
        continue;
      }

      // 2) Satır başındaysak tam sızıntı veya olası sızıntı öneki kontrolü.
      if (atLineStart) {
        if (START_LINE_RE.test(pending)) {
          mode = 'suppressing';
          continue;
        }
        if (isPotentialLeakPrefix(pending)) {
          return;
        }
      }

      // 3) Normal satır işleme.
      const nl = pending.indexOf('\n');
      if (nl < 0) {
        // Satır başı fence açılışı (` ``` ` / `~~~`) bölünmüş olabilir; satır bitene kadar tut.
        if (atLineStart && POSSIBLE_FENCE_PREFIX_RE.test(pending)) return;
        // Sondaki yalnız `\r` karakteri bir sonraki `\n` ile satır sonu oluşturabilir.
        if (pending.endsWith('\r')) {
          const safe = pending.slice(0, -1);
          if (safe) {
            emitClean(safe, out);
            pending = '\r';
          }
          return;
        }
        emitClean(pending, out);
        pending = '';
        return;
      }

      // Tamamlanmış normal satır: fence açılıp açılmadığını kontrol et.
      const lineText = pending.slice(0, nl);
      const nextFence = atLineStart ? advanceFenceForLine(null, lineText) : null;
      if (nextFence !== null) {
        fence = nextFence;
        emitClean(pending.slice(0, nl + 1), out);
        pending = pending.slice(nl + 1);
        continue;
      }

      // Satır metnini (sondaki `\r?\n` hariç) hemen sal; `\r?\n` sonraki iterasyonda `leadWs`
      // olarak bir sonraki satırla birlikte değerlendirilecek.
      const bodyEnd = nl > 0 && pending[nl - 1] === '\r' ? nl - 1 : nl;
      if (bodyEnd > 0) {
        emitClean(pending.slice(0, bodyEnd), out);
      }
      pending = pending.slice(bodyEnd);
    }
  };

  return {
    push(chunk: string): string {
      if (typeof chunk !== 'string' || chunk.length === 0) return '';
      pending += chunk;
      const out: string[] = [];
      processPending(out);
      return out.join('');
    },

    flush(): string {
      const out: string[] = [];
      if (mode === 'post_close') {
        pending = pending.replace(/^[ \t\r\n]+/, '');
        if (pending.length > 0 && !isExactWord(pending, POST_CLOSE_ROLES)) {
          emitClean(pending, out);
        }
      } else if (mode === 'normal' && pending.length > 0) {
        emitClean(pending, out);
      }
      pending = '';
      mode = 'normal';
      fence = null;
      emittedAny = false;
      emittedEndedWithNewline = true;
      needSeparatorAfterSuppress = false;
      atLineStart = true;
      return out.join('');
    },

    reset(): void {
      mode = 'normal';
      pending = '';
      fence = null;
      emittedAny = false;
      emittedEndedWithNewline = true;
      needSeparatorAfterSuppress = false;
      atLineStart = true;
    },
  };
}

export function stripLeakedSystemMessages(
  text: string,
  options?: { streaming?: boolean }
): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  const streaming = options?.streaming === true;
  if (
    !streaming &&
    !text.includes(SYSTEM_OPEN_TAG) &&
    !text.includes('The following is a <SYSTEM_MESSAGE>')
  ) {
    return text;
  }
  const filter = createLeakedSystemMessageFilter();
  const body = filter.push(text);
  if (streaming) return body;
  const tail = filter.flush();
  return body + tail;
}
