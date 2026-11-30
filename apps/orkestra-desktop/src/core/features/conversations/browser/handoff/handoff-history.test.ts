import type { TranscriptTurn } from '@orkestra/chat-ui';
import { describe, expect, it, vi } from 'vitest';
import {
  collectHistoryTurns,
  createResilientHistoryPageLoader,
  handoffTitle,
  type HistoryPageResult,
} from './handoff-history';

const turn = (seq: number) => ({ id: `t${seq}`, seq, items: [] });
const page = (
  turns: ReturnType<typeof turn>[],
  nextCursor: number | null,
  unavailable?: true
): HistoryPageResult => ({
  success: true,
  data: { turns, nextCursor, ...(unavailable ? { unavailable } : {}) },
});

describe('collectHistoryTurns', () => {
  it('sayfaları eskiden yeniye birleştirir', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(page([turn(3), turn(4)], 3))
      .mockResolvedValueOnce(page([turn(1), turn(2)], null));
    const turns = await collectHistoryTurns(load);
    expect(turns.map((t) => t.seq)).toEqual([1, 2, 3, 4]);
    expect(load).toHaveBeenNthCalledWith(1, undefined);
    expect(load).toHaveBeenNthCalledWith(2, 3);
  });

  it('sayfa sayısını sınırlar', async () => {
    const load = vi.fn().mockResolvedValue(page([turn(1)], 1));
    await collectHistoryTurns(load);
    expect(load).toHaveBeenCalledTimes(6);
  });

  it('okunamayınca ekrandaki turlara düşer', async () => {
    const load = vi.fn().mockResolvedValue({ success: false, error: 'x' });
    expect(await collectHistoryTurns(load, [turn(9)])).toEqual([turn(9)]);
    const unavailable = vi.fn().mockResolvedValue(page([], null, true));
    expect(await collectHistoryTurns(unavailable, [turn(9)])).toEqual([turn(9)]);
  });

  it('yedek yokken okuma hatası fırlatır; kullanılamaz geçmiş boş döner', async () => {
    await expect(
      collectHistoryTurns(vi.fn().mockResolvedValue({ success: false, error: 'x' }))
    ).rejects.toThrow('okunamadı');
    expect(await collectHistoryTurns(vi.fn().mockResolvedValue(page([], null, true)))).toEqual([]);
  });
});

describe('handoffTitle', () => {
  it('eki ekler ve başlık sınırını aşmaz', () => {
    expect(handoffTitle('Hata', 'fork')).toBe('Hata (çatal)');
    expect(handoffTitle('Hata', 'handoff')).toBe('Hata (devir)');
    expect(handoffTitle('a'.repeat(500), 'fork').length).toBeLessThanOrEqual(100);
    expect(handoffTitle('  ', 'fork')).toBe('Sohbet (çatal)');
  });
});

function fullTurn(id: string, seq: number): TranscriptTurn {
  return {
    id,
    seq,
    initiator: 'user',
    items: [
      { kind: 'message', id: `u-${id}`, seq: 0, role: 'user', text: `Soru ${id}` },
      { kind: 'message', id: `a-${id}`, seq: 1, role: 'assistant', text: `Yanıt ${id}` },
    ],
  };
}

describe('createResilientHistoryPageLoader', () => {
  it('canlı loadHistory bağlı değil hatası verince SQLite/disk önbelleğinden okur', async () => {
    const t0 = fullTurn('t0', 0);
    const t1 = fullTurn('t1', 1);
    const loader = createResilientHistoryPageLoader(
      {
        loadHistory: vi.fn().mockResolvedValue({
          success: false,
          error: { type: 'invalid_state', message: "ACP conversation 'parent-1' is not attached" },
        }),
        getCachedHistory: vi.fn().mockResolvedValue({ turns: [t0, t1], source: 'cache' }),
      },
      { loadLocalCachedTranscript: vi.fn().mockResolvedValue(null) }
    );

    const res = await loader('parent-1');
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.turns).toEqual([t0, t1]);
      expect(res.data.nextCursor).toBeNull();
    }
  });

  it('IndexedDB önbelleğinde daha fazla tur varsa onu tercih eder', async () => {
    const t0 = fullTurn('t0', 0);
    const t1 = fullTurn('t1', 1);
    const loader = createResilientHistoryPageLoader(
      {
        loadHistory: vi.fn().mockResolvedValue({ success: false, error: 'not attached' }),
        getCachedHistory: vi.fn().mockResolvedValue({ turns: [t0], source: 'cache' }),
      },
      { loadLocalCachedTranscript: vi.fn().mockResolvedValue([t0, t1]) }
    );

    const res = await loader('parent-2');
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.turns).toEqual([t0, t1]);
    }
  });

  it('önbellek boşsa önceki oturum turlarına (getEarlierTurns) düşer', async () => {
    const t0 = fullTurn('earlier-0', 0);
    const loader = createResilientHistoryPageLoader(
      {
        loadHistory: vi.fn().mockResolvedValue({ success: false, error: 'not attached' }),
        getCachedHistory: vi.fn().mockResolvedValue({ turns: [], source: 'empty' }),
        getEarlierTurns: vi.fn().mockResolvedValue({ turns: [t0] }),
      },
      { loadLocalCachedTranscript: vi.fn().mockResolvedValue(null) }
    );

    const res = await loader('parent-3');
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.turns).toEqual([t0]);
    }
  });

  it('canlı loadHistory zaman aşımına uğrarsa beklemeden önbelleğe düşer', async () => {
    const t0 = fullTurn('cached-0', 0);
    const loader = createResilientHistoryPageLoader(
      {
        loadHistory: vi.fn().mockImplementation(() => new Promise(() => {})),
        getCachedHistory: vi.fn().mockResolvedValue({ turns: [t0], source: 'fts' }),
      },
      { loadLocalCachedTranscript: vi.fn().mockResolvedValue(null), liveTimeoutMs: 25 }
    );

    const res = await loader('remote-parent');
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.turns).toEqual([t0]);
    }
  });

  it('canlı oturum bağlıysa doğrudan loadHistory ve sayfalama kullanır', async () => {
    const t0 = fullTurn('live-0', 0);
    const t1 = fullTurn('live-1', 1);
    const getCachedHistory = vi.fn();
    const loader = createResilientHistoryPageLoader(
      {
        loadHistory: vi
          .fn()
          .mockResolvedValueOnce({ success: true, data: { turns: [t1], nextCursor: 1 } })
          .mockResolvedValueOnce({ success: true, data: { turns: [t0], nextCursor: null } }),
        getCachedHistory,
      },
      { loadLocalCachedTranscript: vi.fn().mockResolvedValue(null) }
    );

    const p1 = await loader('live-conv');
    const p2 = await loader('live-conv', 1);
    expect(p1.success && p1.data.turns).toEqual([t1]);
    expect(p2.success && p2.data.turns).toEqual([t0]);
    expect(getCachedHistory).not.toHaveBeenCalled();
  });
});
