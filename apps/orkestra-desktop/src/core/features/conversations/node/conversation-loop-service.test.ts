import { describe, expect, it, vi } from 'vitest';
import {
  formatLoopCountdown,
  parseLoopDurationMs,
  parseLoopSlashCommand,
} from '../api/conversation-loop';
import { ConversationLoopService } from './conversation-loop-service';

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

describe('conversation-loop parser', () => {
  it('parses Turkish and English durations and slash commands', () => {
    expect(parseLoopDurationMs('30sn')).toBe(30_000);
    expect(parseLoopDurationMs('5dk')).toBe(300_000);
    expect(parseLoopDurationMs('2sa')).toBe(7_200_000);
    expect(parseLoopDurationMs('5s')).toBeNull(); // below 15s min

    expect(parseLoopSlashCommand('/loop 5dk 3x derleme bitti mi bak')).toEqual({
      kind: 'create',
      loopKind: 'recurring',
      intervalMs: 300_000,
      prompt: 'derleme bitti mi bak',
      maxRuns: 3,
    });
    expect(parseLoopSlashCommand('/timer 10m tekrar dene')).toEqual({
      kind: 'create',
      loopKind: 'once',
      intervalMs: 600_000,
      prompt: 'tekrar dene',
      maxRuns: 1,
    });
    expect(parseLoopSlashCommand('/loop durdur')).toEqual({ kind: 'cancel-all' });
    expect(formatLoopCountdown(125_000)).toBe('02:05');
  });
});

describe('ConversationLoopService', () => {
  it('fires recurring and one-shot prompts and defers safely when busy', async () => {
    let clock = 1_000_000;
    const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let busy = true;
    const sent: string[] = [];

    const service = new ConversationLoopService({
      logger: silentLogger as never,
      now: () => clock,
      isConversationBusy: async () => busy,
      dispatchPrompt: async (_cid, prompt) => {
        sent.push(prompt);
        return { ok: true };
      },
      setTimer: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      },
    });

    const loop = service.create({
      conversationId: 'conv-1',
      kind: 'recurring',
      intervalMs: 60_000,
      prompt: 'Durumu kontrol et',
      maxRuns: 2,
    });
    expect(loop.status).toBe('active');
    expect(scheduled).toHaveLength(1);

    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // First tick while busy -> defers safely without dispatching
    clock += 60_000;
    scheduled[0]!.fn();
    await flush();
    expect(sent).toEqual([]);
    expect(service.list('conv-1')[0]?.lastResult).toBe('deferred-busy');
    expect(scheduled).toHaveLength(2);

    // Next retry when idle -> runs #1
    busy = false;
    clock += 30_000;
    scheduled[1]!.fn();
    await flush();
    expect(sent).toEqual(['Durumu kontrol et']);
    expect(service.list('conv-1')[0]?.runCount).toBe(1);
    expect(service.list('conv-1')[0]?.status).toBe('active');

    // Run #2 reaches maxRuns -> completes
    clock += 60_000;
    scheduled[2]!.fn();
    await flush();
    expect(sent).toEqual(['Durumu kontrol et', 'Durumu kontrol et']);
    expect(service.list('conv-1')[0]?.status).toBe('completed');
    service.dispose();
  });

  it('preserves failed one-shot timers as paused error and records deferred-busy on paused triggerNow', async () => {
    const clock = 2_000_000;
    let busy = false;
    const service = new ConversationLoopService({
      logger: silentLogger as never,
      now: () => clock,
      isConversationBusy: async () => busy,
      dispatchPrompt: async () => ({ ok: false, error: 'Oturum koptu' }),
      setTimer: () => ({}) as unknown as ReturnType<typeof setTimeout>,
      clearTimer: () => {},
    });

    const once = service.create({
      conversationId: 'conv-err',
      kind: 'once',
      intervalMs: 60_000,
      prompt: 'Tek seferlik dene',
    });
    const failed = await service.triggerNow(once.id);
    expect(failed?.status).toBe('paused');
    expect(failed?.runCount).toBe(0);
    expect(failed?.lastResult).toBe('error');
    expect(failed?.lastError).toBe('Oturum koptu');

    // Duraklatılmış görevde meşgulken manuel tetikleme deferred-busy işaretlemeli
    busy = true;
    const deferred = await service.triggerNow(once.id);
    expect(deferred?.status).toBe('paused');
    expect(deferred?.lastResult).toBe('deferred-busy');
    service.dispose();
  });
});
