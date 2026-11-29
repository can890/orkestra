import { z } from 'zod';

export const MIN_LOOP_INTERVAL_MS = 15_000;
export const MAX_LOOP_INTERVAL_MS = 24 * 60 * 60_000;
export const DEFAULT_LOOP_MAX_RUNS = 20;
export const MAX_LOOP_MAX_RUNS = 100;
export const MAX_ACTIVE_LOOPS_PER_CONVERSATION = 5;

export const conversationLoopKindSchema = z.enum(['recurring', 'once']);
export type ConversationLoopKind = z.infer<typeof conversationLoopKindSchema>;

export const conversationLoopStatusSchema = z.enum(['active', 'paused', 'completed', 'cancelled']);
export type ConversationLoopStatus = z.infer<typeof conversationLoopStatusSchema>;

export const conversationLoopEntrySchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  kind: conversationLoopKindSchema,
  intervalMs: z.number().int().min(MIN_LOOP_INTERVAL_MS).max(MAX_LOOP_INTERVAL_MS),
  prompt: z.string().min(1).max(4000),
  status: conversationLoopStatusSchema,
  createdAt: z.number().int(),
  nextRunAt: z.number().int().nullable(),
  lastRunAt: z.number().int().nullable(),
  runCount: z.number().int().nonnegative(),
  maxRuns: z.number().int().min(1).max(MAX_LOOP_MAX_RUNS),
  lastResult: z.enum(['ok', 'deferred-busy', 'error']).nullable(),
  lastError: z.string().optional(),
});
export type ConversationLoopEntry = z.infer<typeof conversationLoopEntrySchema>;

export const createConversationLoopInputSchema = z.object({
  conversationId: z.string().min(1),
  kind: conversationLoopKindSchema,
  intervalMs: z.number().int().min(MIN_LOOP_INTERVAL_MS).max(MAX_LOOP_INTERVAL_MS),
  prompt: z.string().trim().min(1).max(4000),
  maxRuns: z.number().int().min(1).max(MAX_LOOP_MAX_RUNS).optional(),
});
export type CreateConversationLoopInput = z.infer<typeof createConversationLoopInputSchema>;

/** `30s`, `30sn`, `5m`, `5dk`, `1h`, `1sa` biçimindeki süreyi milisaniyeye çevirir. */
export function parseLoopDurationMs(token: string): number | null {
  const match = /^(\d+(?:[.,]\d+)?)\s*(sn|s|dk|m|sa|h)$/i.exec(token.trim());
  if (!match) return null;
  const numeric = Number(match[1]!.replace(',', '.'));
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const unit = match[2]!.toLowerCase();
  let multiplier = 1_000;
  if (unit === 'dk' || unit === 'm') multiplier = 60_000;
  else if (unit === 'sa' || unit === 'h') multiplier = 3_600_000;
  const ms = Math.round(numeric * multiplier);
  if (ms < MIN_LOOP_INTERVAL_MS || ms > MAX_LOOP_INTERVAL_MS) return null;
  return ms;
}

export type LoopSlashCommand =
  | { kind: 'open-ui'; defaultKind: ConversationLoopKind }
  | { kind: 'cancel-all' }
  | {
      kind: 'create';
      loopKind: ConversationLoopKind;
      intervalMs: number;
      prompt: string;
      maxRuns: number;
    }
  | { kind: 'invalid'; message: string };

/** `/loop`, `/dongu`, `/timer` ve `/zamanlayici` komutlarını çözümler. */
export function parseLoopSlashCommand(raw: string): LoopSlashCommand | null {
  const trimmed = raw.trim();
  const cmdMatch = /^\/(loop|dongu|döngü|timer|zamanlayici|zamanlayıcı)(?:\s+(.*))?$/i.exec(trimmed);
  if (!cmdMatch) return null;

  const cmd = cmdMatch[1]!.toLowerCase();
  const loopKind: ConversationLoopKind =
    cmd === 'timer' || cmd === 'zamanlayici' || cmd === 'zamanlayıcı' ? 'once' : 'recurring';
  const rest = (cmdMatch[2] ?? '').trim();

  if (!rest) return { kind: 'open-ui', defaultKind: loopKind };
  if (/^(stop|durdur|cancel|iptal)$/i.test(rest)) {
    return { kind: 'cancel-all' };
  }

  const tokens = rest.split(/\s+/);
  const firstToken = tokens[0] ?? '';
  const intervalMs = parseLoopDurationMs(firstToken);
  if (intervalMs === null) {
    return {
      kind: 'invalid',
      message:
        'Geçerli bir süre yazın (en az 15sn, en fazla 24sa). Örnek: /loop 5dk derleme bitti mi bak',
    };
  }

  let cursor = 1;
  let maxRuns = loopKind === 'once' ? 1 : DEFAULT_LOOP_MAX_RUNS;
  const secondToken = tokens[1] ?? '';
  const repeatMatch = /^(\d+)x$/i.exec(secondToken);
  if (repeatMatch && loopKind === 'recurring') {
    const parsedMax = Number(repeatMatch[1]);
    if (parsedMax >= 1 && parsedMax <= MAX_LOOP_MAX_RUNS) {
      maxRuns = parsedMax;
      cursor = 2;
    }
  }

  const prompt = tokens.slice(cursor).join(' ').trim();
  if (!prompt) {
    return {
      kind: 'invalid',
      message: 'Zamanlayıcı tetiklendiğinde gönderilecek mesajı da yazın. Örnek: /loop 5dk durumu kontrol et',
    };
  }

  return { kind: 'create', loopKind, intervalMs, prompt, maxRuns };
}

export function formatLoopInterval(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} sa`;
  if (ms % 60_000 === 0) return `${ms / 60_000} dk`;
  return `${Math.round(ms / 1_000)} sn`;
}

export function formatLoopCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1_000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}sa ${String(mins).padStart(2, '0')}dk`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
