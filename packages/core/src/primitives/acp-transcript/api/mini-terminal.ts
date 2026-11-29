import { z } from 'zod';

/** Ajanların gördüğü MCP sunucu adı; `open_mini_terminal` aracını sunar. */
export const MINI_TERMINAL_MCP_SERVER_NAME = 'orkestra-extras';
export const MINI_TERMINAL_TOOL_NAME = 'open_mini_terminal';

/** Başlık, komut ve açıklama uzunluk sınırları. */
export const MINI_TERMINAL_MAX_TITLE_LENGTH = 100;
export const MINI_TERMINAL_MAX_COMMAND_LENGTH = 8_000;
export const MINI_TERMINAL_MAX_CWD_LENGTH = 500;
export const MINI_TERMINAL_MAX_DESCRIPTION_LENGTH = 400;

/**
 * Sohbet içinde açılan etkileşimli mini terminal kartının girdisi.
 * Araç çağrısının girdisi transcript'te bu şekliyle tutulur; geçmiş yeniden
 * yüklendiğinde kart ek depolama olmadan geri çizilir.
 */
export const transcriptMiniTerminalSchema = z.object({
  title: z.string(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  description: z.string().optional(),
});

export type TranscriptMiniTerminal = z.infer<typeof transcriptMiniTerminalSchema>;

export type MiniTerminalValidation =
  | { success: true; data: TranscriptMiniTerminal }
  | { success: false; error: string };

function unquoteScalar(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * `open_mini_terminal` girdisini doğrular: başlık (1-100 karakter), isteğe bağlı
 * komut, çalışma dizini ve açıklama.
 */
export function validateMiniTerminalInput(input: unknown): MiniTerminalValidation {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      success: false,
      error: 'Girdi bir nesne olmalı: { title, command?, cwd?, description? }.',
    };
  }
  const raw = input as Record<string, unknown>;
  const rawTitle = unquoteScalar(raw.title);
  if (typeof rawTitle !== 'string') {
    return { success: false, error: 'title alanı metin olmalı.' };
  }
  const title = rawTitle.trim();
  if (title.length === 0) {
    return { success: false, error: 'title boş olamaz.' };
  }
  if (title.length > MINI_TERMINAL_MAX_TITLE_LENGTH) {
    return {
      success: false,
      error: `title en fazla ${MINI_TERMINAL_MAX_TITLE_LENGTH} karakter olabilir.`,
    };
  }

  let command: string | undefined;
  if (raw.command !== undefined && raw.command !== null) {
    const rawCommand = unquoteScalar(raw.command);
    if (typeof rawCommand !== 'string') {
      return { success: false, error: 'command alanı metin olmalı.' };
    }
    if (rawCommand.length > MINI_TERMINAL_MAX_COMMAND_LENGTH) {
      return {
        success: false,
        error: `command en fazla ${MINI_TERMINAL_MAX_COMMAND_LENGTH} karakter olabilir.`,
      };
    }
    const trimmedCmd = rawCommand.trim();
    if (trimmedCmd.length > 0) command = trimmedCmd;
  }

  let cwd: string | undefined;
  if (raw.cwd !== undefined && raw.cwd !== null) {
    const rawCwd = unquoteScalar(raw.cwd);
    if (typeof rawCwd !== 'string') {
      return { success: false, error: 'cwd alanı metin olmalı.' };
    }
    const trimmedCwd = rawCwd.trim();
    if (trimmedCwd.length > MINI_TERMINAL_MAX_CWD_LENGTH) {
      return {
        success: false,
        error: `cwd en fazla ${MINI_TERMINAL_MAX_CWD_LENGTH} karakter olabilir.`,
      };
    }
    if (trimmedCwd.length > 0) cwd = trimmedCwd;
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== null) {
    const rawDesc = unquoteScalar(raw.description);
    if (typeof rawDesc !== 'string') {
      return { success: false, error: 'description alanı metin olmalı.' };
    }
    const trimmedDesc = rawDesc.trim();
    if (trimmedDesc.length > MINI_TERMINAL_MAX_DESCRIPTION_LENGTH) {
      return {
        success: false,
        error: `description en fazla ${MINI_TERMINAL_MAX_DESCRIPTION_LENGTH} karakter olabilir.`,
      };
    }
    if (trimmedDesc.length > 0) description = trimmedDesc;
  }

  return {
    success: true,
    data: {
      title,
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(description !== undefined ? { description } : {}),
    },
  };
}

/**
 * Bir araç çağrısı adının Orkestra mini terminal aracı olup olmadığı.
 */
export function isMiniTerminalToolName(name: string | null | undefined): boolean {
  if (!name) return false;
  const unquoted = unquoteScalar(name);
  if (typeof unquoted !== 'string') return false;
  const lower = unquoted.trim().toLowerCase();
  if (!lower.includes(MINI_TERMINAL_TOOL_NAME)) return false;
  return (
    lower.includes(MINI_TERMINAL_MCP_SERVER_NAME) ||
    /(?:^|__|[:/.\s])open_mini_terminal$/.test(lower)
  );
}

/** MCP çağrısı `server` ve `tool` alanlarını ayrı veriyorsa aynı kural. */
export function isMiniTerminalMcpCall(call: { server?: string; tool: string }): boolean {
  if (call.server !== undefined) {
    return (
      call.server === MINI_TERMINAL_MCP_SERVER_NAME &&
      call.tool.trim().endsWith(MINI_TERMINAL_TOOL_NAME)
    );
  }
  return isMiniTerminalToolName(call.tool);
}

/**
 * Antigravity `call_mcp_tool` gibi sarılmış ham girdilerin `open_mini_terminal`
 * çağrısı olup olmadığını kontrol eder (`{ ServerName, ToolName, Arguments }`).
 */
export function isMiniTerminalRawInput(rawInput: unknown): boolean {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return false;
  }
  const record = rawInput as Record<string, unknown>;
  const toolVal = unquoteScalar(
    record.ToolName ?? record.tool_name ?? record.toolName ?? record.tool
  );
  if (typeof toolVal !== 'string') return false;
  const serverVal = unquoteScalar(
    record.ServerName ?? record.server_name ?? record.serverName ?? record.server
  );
  if (typeof serverVal === 'string' && serverVal.trim().length > 0) {
    return isMiniTerminalMcpCall({ server: serverVal.trim(), tool: toolVal.trim() });
  }
  return isMiniTerminalToolName(toolVal);
}

function unwrapCandidate(rawInput: unknown): unknown {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{')) {
      try {
        return unwrapCandidate(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return undefined;
  }
  const record = rawInput as Record<string, unknown>;
  const nested = record.arguments ?? record.Arguments ?? record.input;
  if (nested !== undefined && nested !== null) {
    return unwrapCandidate(nested) ?? rawInput;
  }
  return rawInput;
}

/**
 * ACP `rawInput` değerinden mini terminal girdisini çıkarır.
 */
export function extractMiniTerminalInput(rawInput: unknown): TranscriptMiniTerminal | undefined {
  const candidate = unwrapCandidate(rawInput);
  if (!candidate) return undefined;
  const result = validateMiniTerminalInput(candidate);
  return result.success ? result.data : undefined;
}
