import type { ChatMiniTerminalHost, ChatMiniTerminalSnapshot } from '@orkestra/chat-ui';
import { ReplicaLog, type LogSink } from '@orkestra/wire/live';
import type { LiveLogSnapshotData } from '@orkestra/wire/rpc';
import type { TerminalRuntimeKey } from '@core/features/terminals/api';
import { getTerminalsClient } from '@core/features/terminals/api/browser/client';
import { log } from '@core/primitives/logging/browser/logger';

const MAX_LINES = 400;
const INLINE_POLL_MS = 100;

export interface AnsiLineBufferState {
  lines: string[];
  current: string;
}

/**
 * Pure terminal output cleaner: strips ANSI CSI/OSC/control escape sequences and applies
 * carriage returns (`\r`), newlines (`\n`), and backspaces (`\b`) into readable lines.
 */
export function createAnsiLineBuffer(): AnsiLineBufferState {
  return { lines: [], current: '' };
}

export function appendTerminalChunk(state: AnsiLineBufferState, rawChunk: string): void {
  if (!rawChunk) return;
  const cleaned = rawChunk
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][A-Za-z0-9]/g, '')
    .replace(/\u001b[@-_]/g, '');

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === '\n') {
      state.lines.push(state.current);
      state.current = '';
      if (state.lines.length > MAX_LINES) {
        state.lines.splice(0, state.lines.length - MAX_LINES);
      }
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') continue;
      state.current = '';
    } else if (ch === '\b') {
      if (state.current.length > 0) {
        state.current = state.current.slice(0, -1);
      }
    } else if (ch === '\t') {
      state.current += '  ';
    } else if (ch >= ' ' || ch > '\u007f') {
      state.current += ch;
    }
  }
}

export function snapshotLines(state: AnsiLineBufferState): string[] {
  const result = state.current.length > 0 ? [...state.lines, state.current] : [...state.lines];
  let start = 0;
  while (start < result.length && result[start]!.trim() === '') start += 1;
  return result.slice(start);
}

export function outputStringToLines(rawOutput: string): string[] {
  if (!rawOutput) return [];
  const buf = createAnsiLineBuffer();
  appendTerminalChunk(buf, rawOutput);
  return snapshotLines(buf);
}

/**
 * Parses Claude Code style `!` bang commands entered in the chat composer.
 * Returns `{ openOnly: true }` for bare `!`, `{ command }` for `!git status` / `! ls`,
 * or `null` for normal chat messages.
 */
export function parseComposerBangCommand(
  rawValue: string
): { openOnly: true } | { openOnly: false; command: string } | null {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('!')) return null;
  if (trimmed === '!') return { openOnly: true };
  if (trimmed.startsWith('!!')) return null;
  const cmd = trimmed.slice(1).trim();
  if (!cmd) return { openOnly: true };
  return { openOnly: false, command: cmd };
}

interface CardSession {
  cardId: string;
  mode: 'none' | 'local' | 'pty';
  inlineRunId: string | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  key: TerminalRuntimeKey | null;
  cwd?: string;
  logBinding: ReplicaLog | null;
  buffer: AnsiLineBufferState;
  snapshot: ChatMiniTerminalSnapshot;
  listeners: Set<(snapshot: ChatMiniTerminalSnapshot) => void>;
}

export interface ChatMiniTerminalControllerOptions {
  projectId: string;
  taskId: string;
  onOpenInSidebarTerminal: (command: string, options?: { cwd?: string }) => Promise<void>;
  onOpenInChatMiniTerminal?: (command: string, options?: { cwd?: string }) => Promise<void>;
  onAttachOutputToDraft: (command: string, output: string) => void;
}

function errorText(error: unknown, fallback: string): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    typeof (error as { type?: unknown }).type === 'string'
  ) {
    return `${fallback} (${(error as { type: string }).type})`;
  }
  return error instanceof Error ? error.message : fallback;
}

/**
 * Manages live inline execution for both `open_mini_terminal` cards AND runnable shell
 * code blocks directly inside the chat transcript.
 *
 * - On local workspaces: uses `terminals.inlineRun` (`zsh --no-banghist -lc`) so commands
 *   start in milliseconds with zero prompt noise, zero `dquote>` bang-history bugs, live
 *   stdout/stderr streaming, interactive stdin, real exit codes, and clean process-group stop.
 * - On remote SSH workspaces: transparently falls back to an ephemeral PTY via `startMini`.
 */
export class ChatMiniTerminalController implements ChatMiniTerminalHost {
  private readonly cards = new Map<string, CardSession>();
  private disposed = false;

  constructor(private readonly options: ChatMiniTerminalControllerOptions) {}

  subscribe(cardId: string, listener: (snapshot: ChatMiniTerminalSnapshot) => void): () => void {
    const session = this.ensureCard(cardId);
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  getSnapshot(cardId: string): ChatMiniTerminalSnapshot | null {
    return this.cards.get(cardId)?.snapshot ?? null;
  }

  async run(cardId: string, command: string, options?: { cwd?: string }): Promise<void> {
    if (this.disposed) return;
    const trimmed = command.trim();
    if (!trimmed) return;

    const card = this.ensureCard(cardId);
    const normalizedCwd = options?.cwd?.trim() || undefined;

    await this.teardownCardRuntime(card);

    card.cwd = normalizedCwd;
    card.buffer = createAnsiLineBuffer();
    this.emit(card, {
      status: 'starting',
      command: trimmed,
      lines: [],
      exitCode: null,
      durationMs: 0,
      error: undefined,
    });

    try {
      const client = await getTerminalsClient();
      const runId = `${cardId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-24)}-${Date.now().toString(36)}`;
      const startRes = await client.inlineRun({
        runId,
        projectId: this.options.projectId,
        taskId: this.options.taskId,
        command: trimmed,
        ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
      });

      if (this.disposed) {
        if (startRes.success && startRes.data.mode === 'local') {
          void client.inlineStop({ runId }).catch(() => {});
        }
        return;
      }

      if (!startRes.success) {
        this.emit(card, {
          status: 'error',
          command: trimmed,
          lines: [],
          error: errorText(startRes.error, 'Komut başlatılamadı'),
        });
        return;
      }

      if (startRes.data.mode === 'local') {
        card.mode = 'local';
        card.inlineRunId = runId;
        this.emit(card, {
          status: 'running',
          command: trimmed,
          lines: [],
          exitCode: null,
          durationMs: 0,
          error: undefined,
        });
        this.schedulePoll(card, runId, trimmed);
        return;
      }

      // Remote SSH workspace fallback: run inside an ephemeral PTY.
      await this.runViaEphemeralPty(card, runId, trimmed, normalizedCwd);
    } catch (error) {
      this.emit(card, {
        status: 'error',
        command: trimmed,
        lines: snapshotLines(card.buffer),
        error: errorText(error, 'Mini terminal çalıştırılamadı'),
      });
    }
  }

  async sendInput(cardId: string, data: string): Promise<void> {
    const card = this.cards.get(cardId);
    if (!card || this.disposed) return;
    try {
      const client = await getTerminalsClient();
      if (card.mode === 'local' && card.inlineRunId) {
        await client.inlineSendInput({ runId: card.inlineRunId, data });
        return;
      }
      if (card.mode === 'pty' && card.key) {
        await client.sendInput({ ...card.key, data });
      }
    } catch (error) {
      log.warn('ChatMiniTerminalController: sendInput failed', { cardId, error });
    }
  }

  async stop(cardId: string): Promise<void> {
    const card = this.cards.get(cardId);
    if (!card) return;
    await this.teardownCardRuntime(card);
    this.emit(card, {
      ...card.snapshot,
      status: 'stopped',
    });
  }

  openInSidebarTerminal(command: string, options?: { cwd?: string }): Promise<void> {
    return this.options.onOpenInSidebarTerminal(command, options);
  }

  openInChatMiniTerminal(command: string, options?: { cwd?: string }): Promise<void> {
    if (this.options.onOpenInChatMiniTerminal) {
      return this.options.onOpenInChatMiniTerminal(command, options);
    }
    return this.options.onOpenInSidebarTerminal(command, options);
  }

  attachOutputToDraft(command: string, output: string): void {
    this.options.onAttachOutputToDraft(command, output);
  }

  dispose(): void {
    this.disposed = true;
    for (const card of this.cards.values()) {
      void this.teardownCardRuntime(card);
      card.listeners.clear();
    }
    this.cards.clear();
  }

  private schedulePoll(card: CardSession, runId: string, command: string): void {
    const poll = async () => {
      if (this.disposed || card.inlineRunId !== runId) return;
      try {
        const client = await getTerminalsClient();
        const res = await client.inlineStatus({ runId });
        if (this.disposed || card.inlineRunId !== runId) return;
        if (!res.success) {
          this.emit(card, {
            ...card.snapshot,
            status: 'error',
            error: errorText(res.error, 'Komut durumu alınamadı'),
          });
          return;
        }
        const { status, exitCode, output, durationMs } = res.data;
        const lines = outputStringToLines(output);
        this.emit(card, {
          status,
          command,
          lines,
          exitCode,
          durationMs,
          error: undefined,
        });
        if (status === 'running') {
          card.pollTimer = setTimeout(() => void poll(), INLINE_POLL_MS);
        } else {
          card.pollTimer = null;
        }
      } catch (error) {
        if (this.disposed || card.inlineRunId !== runId) return;
        this.emit(card, {
          ...card.snapshot,
          status: 'error',
          error: errorText(error, 'Çıktı okunamadı'),
        });
      }
    };
    // First check fast (40ms) so short commands finish almost instantaneously.
    card.pollTimer = setTimeout(() => void poll(), 40);
  }

  private async runViaEphemeralPty(
    card: CardSession,
    runId: string,
    trimmed: string,
    normalizedCwd?: string
  ): Promise<void> {
    const client = await getTerminalsClient();
    const startResult = await client.startMini({
      id: runId,
      projectId: this.options.projectId,
      taskId: this.options.taskId,
      ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
      initialSize: { cols: 88, rows: 16 },
    });
    if (this.disposed) {
      if (startResult.success) void client.kill(startResult.data.key).catch(() => {});
      return;
    }
    if (!startResult.success) {
      this.emit(card, {
        status: 'error',
        command: trimmed,
        lines: [],
        error: errorText(startResult.error, 'Mini terminal başlatılamadı'),
      });
      return;
    }

    const key = startResult.data.key;
    card.mode = 'pty';
    card.key = key;

    const sink: LogSink = {
      reset: (data: LiveLogSnapshotData) => {
        card.buffer = createAnsiLineBuffer();
        if (data.text) appendTerminalChunk(card.buffer, data.text);
        this.emit(card, {
          ...card.snapshot,
          status: 'running',
          lines: snapshotLines(card.buffer),
        });
      },
      append: (chunk: string) => {
        appendTerminalChunk(card.buffer, chunk);
        this.emit(card, {
          ...card.snapshot,
          status: 'running',
          lines: snapshotLines(card.buffer),
        });
      },
    };

    const binding = new ReplicaLog(client.output.handle(key), { store: sink });
    card.logBinding = binding;
    await binding.ready;

    if (this.disposed || card.key !== key) return;

    this.emit(card, {
      status: 'running',
      command: trimmed,
      lines: snapshotLines(card.buffer),
      error: undefined,
    });

    const raw = trimmed.replace(/\r\n/g, '\n');
    const safeCmd =
      raw.includes('!') || raw.includes('\n')
        ? `eval '${raw.replace(/'/g, "'\\''")}'`
        : raw;
    window.setTimeout(() => {
      if (this.disposed || card.key !== key) return;
      void client.sendInput({ ...key, data: `${safeCmd}\r` }).catch((err) => {
        log.warn('ChatMiniTerminalController: failed to dispatch PTY command', { err });
      });
    }, 240);
  }

  private ensureCard(cardId: string): CardSession {
    let card = this.cards.get(cardId);
    if (!card) {
      card = {
        cardId,
        mode: 'none',
        inlineRunId: null,
        pollTimer: null,
        key: null,
        logBinding: null,
        buffer: createAnsiLineBuffer(),
        snapshot: { status: 'idle', command: '', lines: [] },
        listeners: new Set(),
      };
      this.cards.set(cardId, card);
    }
    return card;
  }

  private emit(card: CardSession, next: ChatMiniTerminalSnapshot): void {
    card.snapshot = next;
    for (const listener of card.listeners) {
      listener(next);
    }
  }

  private async teardownCardRuntime(card: CardSession): Promise<void> {
    if (card.pollTimer) {
      clearTimeout(card.pollTimer);
      card.pollTimer = null;
    }
    const prevRunId = card.inlineRunId;
    const binding = card.logBinding;
    const key = card.key;
    card.inlineRunId = null;
    card.logBinding = null;
    card.key = null;
    card.mode = 'none';

    if (prevRunId) {
      try {
        const client = await getTerminalsClient();
        await client.inlineStop({ runId: prevRunId });
      } catch {
        // Already exited.
      }
    }
    if (binding) {
      void binding.dispose().catch(() => {});
    }
    if (key) {
      try {
        const client = await getTerminalsClient();
        await client.kill(key);
      } catch {
        // Ephemeral PTY may already have exited cleanly.
      }
    }
  }
}
