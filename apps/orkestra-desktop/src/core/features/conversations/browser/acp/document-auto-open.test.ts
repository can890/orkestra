import { describe, expect, it } from 'vitest';
import {
  AutoOpenLedger,
  documentToAutoOpen,
  latestTurn,
  type AutoOpenTurn,
  type DocumentLink,
} from './document-auto-open';

// chat-ui paketi Node ortamında yüklenemez (DOM ister); gerçek ayıklama ve sınıflandırma
// `packages/chat-ui/src/lib/artifact-references.test.ts` içinde sınanır. Burada aynı sözleşmenin
// küçük bir taklidi: mutlak yola verilen açık `[ad](yol)` bağlantısı, belge uzantısıyla.
const documentLinks = (text: string): DocumentLink[] =>
  [...text.matchAll(/(?<!!)\[([^\]]*)\]\((\/[^\s)]+\.(?:md|txt|html?|csv|docx))\)/g)].map(
    (match) => ({ uri: match[2]!, name: match[1]! })
  );

const assistant = (text: string) => ({ kind: 'message', role: 'assistant', text });

describe('documentToAutoOpen', () => {
  it('picks the document linked in the final summary of a finished turn', () => {
    const turn: AutoOpenTurn = {
      id: 't1',
      outcome: { kind: 'done' },
      items: [
        assistant('Önce projeyi inceliyorum.'),
        { kind: 'tool', text: '[eski.md](/tmp/eski.md)' },
        assistant(
          'Prompt hazır: [AJAN-PROMPT.md](/Users/u/and-mac/research/AJAN-PROMPT.md)\n' +
            'Görsel: ![kapak](/tmp/kapak.png)'
        ),
      ],
    };
    expect(documentToAutoOpen(turn, documentLinks)).toEqual({
      uri: '/Users/u/and-mac/research/AJAN-PROMPT.md',
      name: 'AJAN-PROMPT.md',
    });
  });

  it('takes the last document when a message links several', () => {
    const turn: AutoOpenTurn = {
      id: 't1',
      items: [assistant('[plan](/tmp/plan.md) ve [rapor](/tmp/rapor.html)')],
    };
    expect(documentToAutoOpen(turn, documentLinks)?.uri).toBe('/tmp/rapor.html');
  });

  it('falls back to an earlier assistant message of the same turn', () => {
    const turn: AutoOpenTurn = {
      id: 't1',
      items: [assistant('Yazdım: [notlar.md](/tmp/notlar.md)'), assistant('Bitti.')],
    };
    expect(documentToAutoOpen(turn, documentLinks)?.uri).toBe('/tmp/notlar.md');
  });

  it('ignores cancelled turns, user text, relative links, backtick paths and media', () => {
    const cancelled: AutoOpenTurn = {
      id: 't1',
      outcome: { kind: 'cancelled' },
      items: [assistant('[a.md](/tmp/a.md)')],
    };
    expect(documentToAutoOpen(cancelled, documentLinks)).toBeNull();
    const noDocument: AutoOpenTurn = {
      id: 't2',
      items: [
        { kind: 'message', role: 'user', text: '[a.md](/tmp/a.md)' },
        assistant(
          'Bkz. [README.md](README.md), `/tmp/b.md`, [video](/tmp/v.mp4), [arşiv](/tmp/a.zip)'
        ),
      ],
    };
    expect(documentToAutoOpen(noDocument, documentLinks)).toBeNull();
    expect(documentToAutoOpen(null, documentLinks)).toBeNull();
  });
});

describe('latestTurn', () => {
  it('prefers the active turn, then the last displayed one', () => {
    expect(latestTurn(['a', 'b'], 'c')).toBe('c');
    expect(latestTurn(['a', 'b'], null)).toBe('b');
    expect(latestTurn([], null)).toBeNull();
  });
});

describe('AutoOpenLedger', () => {
  it('opens once per turn and conversation', () => {
    const ledger = new AutoOpenLedger();
    expect(ledger.claim('c1', 't1')).toBe(true);
    expect(ledger.claim('c1', 't1')).toBe(false);
    expect(ledger.claim('c1', 't2')).toBe(true);
    expect(ledger.claim('c2', 't1')).toBe(true);
  });

  it('forgets the oldest turns beyond its bound', () => {
    const ledger = new AutoOpenLedger();
    for (let index = 0; index < 65; index++) ledger.claim('c1', `t${index}`);
    expect(ledger.claim('c1', 't0')).toBe(true);
    expect(ledger.claim('c1', 't64')).toBe(false);
  });
});
