import { randomUUID } from 'node:crypto';
import type { Logger } from '@orkestra/shared/logger';
import {
  DEFAULT_LOOP_MAX_RUNS,
  MAX_ACTIVE_LOOPS_PER_CONVERSATION,
  MAX_LOOP_INTERVAL_MS,
  MAX_LOOP_MAX_RUNS,
  MIN_LOOP_INTERVAL_MS,
  type ConversationLoopEntry,
  type CreateConversationLoopInput,
} from '../api/conversation-loop';

export interface ConversationLoopServiceDeps {
  logger: Logger;
  isConversationBusy(conversationId: string): Promise<boolean>;
  dispatchPrompt(conversationId: string, prompt: string): Promise<{ ok: boolean; error?: string }>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

const BUSY_RETRY_CAP_MS = 30_000;

/**
 * Aynı canlı sohbetin içinde çalışan tek seferlik zamanlayıcı ve periyodik takip döngülerini
 * ana süreçte yönetir. Sekme değiştirilse bile zamanlayıcı arka planda kesintisiz çalışır.
 */
export class ConversationLoopService {
  private readonly entries = new Map<string, ConversationLoopEntry>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  constructor(private readonly deps: ConversationLoopServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  list(conversationId: string): ConversationLoopEntry[] {
    return Array.from(this.entries.values())
      .filter((entry) => entry.conversationId === conversationId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  create(input: CreateConversationLoopInput): ConversationLoopEntry {
    const activeCount = Array.from(this.entries.values()).filter(
      (item) =>
        item.conversationId === input.conversationId &&
        (item.status === 'active' || item.status === 'paused')
    ).length;
    if (activeCount >= MAX_ACTIVE_LOOPS_PER_CONVERSATION) {
      throw new Error(
        `Bir sohbette en fazla ${MAX_ACTIVE_LOOPS_PER_CONVERSATION} aktif zamanlayıcı bulunabilir.`
      );
    }

    const intervalMs = Math.min(
      MAX_LOOP_INTERVAL_MS,
      Math.max(MIN_LOOP_INTERVAL_MS, Math.round(input.intervalMs))
    );
    const maxRuns =
      input.kind === 'once'
        ? 1
        : Math.min(MAX_LOOP_MAX_RUNS, Math.max(1, input.maxRuns ?? DEFAULT_LOOP_MAX_RUNS));

    const createdAt = this.now();
    const entry: ConversationLoopEntry = {
      id: randomUUID(),
      conversationId: input.conversationId,
      kind: input.kind,
      intervalMs,
      prompt: input.prompt.trim(),
      status: 'active',
      createdAt,
      nextRunAt: createdAt + intervalMs,
      lastRunAt: null,
      runCount: 0,
      maxRuns,
      lastResult: null,
    };

    this.entries.set(entry.id, entry);
    this.schedule(entry.id, intervalMs);
    return { ...entry };
  }

  pause(id: string): ConversationLoopEntry | null {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== 'active') return entry ? { ...entry } : null;
    this.clearEntryTimer(id);
    const updated: ConversationLoopEntry = { ...entry, status: 'paused', nextRunAt: null };
    this.entries.set(id, updated);
    return { ...updated };
  }

  resume(id: string): ConversationLoopEntry | null {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== 'paused') return entry ? { ...entry } : null;
    const nextRunAt = this.now() + entry.intervalMs;
    const updated: ConversationLoopEntry = { ...entry, status: 'active', nextRunAt };
    this.entries.set(id, updated);
    this.schedule(id, entry.intervalMs);
    return { ...updated };
  }

  cancel(id: string): ConversationLoopEntry | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    this.clearEntryTimer(id);
    const updated: ConversationLoopEntry = { ...entry, status: 'cancelled', nextRunAt: null };
    this.entries.set(id, updated);
    return { ...updated };
  }

  cancelForConversation(conversationId: string): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.conversationId !== conversationId) continue;
      if (entry.status === 'active' || entry.status === 'paused') {
        this.clearEntryTimer(entry.id);
        this.entries.set(entry.id, { ...entry, status: 'cancelled', nextRunAt: null });
        count += 1;
      }
    }
    return count;
  }

  deleteForConversation(conversationId: string): void {
    for (const entry of Array.from(this.entries.values())) {
      if (entry.conversationId !== conversationId) continue;
      this.clearEntryTimer(entry.id);
      this.entries.delete(entry.id);
    }
  }

  async triggerNow(id: string): Promise<ConversationLoopEntry | null> {
    const entry = this.entries.get(id);
    if (!entry || (entry.status !== 'active' && entry.status !== 'paused')) {
      return entry ? { ...entry } : null;
    }
    this.clearEntryTimer(id);
    await this.fire(id, { manual: true });
    const latest = this.entries.get(id);
    return latest ? { ...latest } : null;
  }

  dispose(): void {
    for (const id of Array.from(this.timers.keys())) {
      this.clearEntryTimer(id);
    }
    this.entries.clear();
  }

  private schedule(id: string, delayMs: number): void {
    this.clearEntryTimer(id);
    const handle = this.setTimer(() => {
      this.timers.delete(id);
      void this.fire(id, { manual: false });
    }, Math.max(100, delayMs));
    this.timers.set(id, handle);
  }

  private clearEntryTimer(id: string): void {
    const handle = this.timers.get(id);
    if (handle !== undefined) {
      this.clearTimer(handle);
      this.timers.delete(id);
    }
  }

  private async fire(id: string, options: { manual: boolean }): Promise<void> {
    if (this.inFlight.has(id)) return;
    const current = this.entries.get(id);
    if (!current) return;
    if (!options.manual && current.status !== 'active') return;

    this.inFlight.add(id);
    try {
      const busy = await this.deps.isConversationBusy(current.conversationId).catch(() => false);
      if (busy) {
        const retryMs = Math.min(current.intervalMs, BUSY_RETRY_CAP_MS);
        const still = this.entries.get(id);
        if (still && still.status === 'active') {
          this.entries.set(id, {
            ...still,
            lastResult: 'deferred-busy',
            nextRunAt: this.now() + retryMs,
          });
          this.schedule(id, retryMs);
        }
        return;
      }

      const result = await this.deps.dispatchPrompt(current.conversationId, current.prompt);
      const latest = this.entries.get(id);
      if (!latest || latest.status === 'cancelled') return;

      const executedAt = this.now();
      const nextRunCount = latest.runCount + 1;
      const done = latest.kind === 'once' || nextRunCount >= latest.maxRuns;
      const nextStatus = done ? 'completed' : latest.status;
      const nextRunAt = nextStatus === 'active' ? executedAt + latest.intervalMs : null;

      this.entries.set(id, {
        ...latest,
        runCount: nextRunCount,
        lastRunAt: executedAt,
        lastResult: result.ok ? 'ok' : 'error',
        lastError: result.ok ? undefined : result.error,
        status: nextStatus,
        nextRunAt,
      });

      if (nextStatus === 'active') {
        this.schedule(id, latest.intervalMs);
      }
    } catch (error) {
      this.deps.logger.warn('Conversation loop tick failed', {
        loopId: id,
        conversationId: current.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
      const latest = this.entries.get(id);
      if (latest && latest.status === 'active') {
        const nextRunAt = this.now() + latest.intervalMs;
        this.entries.set(id, {
          ...latest,
          lastResult: 'error',
          lastError: error instanceof Error ? error.message : String(error),
          nextRunAt,
        });
        this.schedule(id, latest.intervalMs);
      }
    } finally {
      this.inFlight.delete(id);
    }
  }
}
