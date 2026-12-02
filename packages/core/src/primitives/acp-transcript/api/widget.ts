import { z } from 'zod';

/** Ajanların gördüğü MCP sunucu adı; `show_widget` aracını sunar. */
export const WIDGET_MCP_SERVER_NAME = 'orkestra-widgets';
export const WIDGET_TOOL_NAME = 'show_widget';

/** Başlık uzunluğu üst sınırı (karakter). */
export const WIDGET_MAX_TITLE_LENGTH = 80;
/** Başlık + içerik için UTF-8 bayt üst sınırı (toplam 200 KB). */
export const WIDGET_MAX_BYTES = 200 * 1024;

/**
 * Sohbet içinde çizilen widget'ın girdisi. `html` ve `svg` alanlarından tam biri bulunur.
 * Araç çağrısının girdisi transcript'te bu şekliyle tutulur; böylece geçmiş yeniden yüklenince
 * widget ayrı bir depolama olmadan çizilebilir.
 */
export const transcriptWidgetSchema = z.object({
  title: z.string(),
  html: z.string().optional(),
  svg: z.string().optional(),
});

export type TranscriptWidget = z.infer<typeof transcriptWidgetSchema>;

export type WidgetValidation =
  | { success: true; data: TranscriptWidget }
  | { success: false; error: string };

const encoder = new TextEncoder();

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
 * `show_widget` girdisini doğrular: başlık (1-80 karakter), tam olarak bir `html` ya da `svg`
 * metni ve toplam boyut sınırı. Ajan verisi güvenilmezdir; geçen değerler normalize edilir.
 */
export function validateWidgetInput(input: unknown): WidgetValidation {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { success: false, error: 'Girdi bir nesne olmalı: { title, html | svg }.' };
  }
  const raw = input as Record<string, unknown>;
  const rawTitle = unquoteScalar(raw.title);
  if (typeof rawTitle !== 'string') {
    return { success: false, error: 'title alanı metin olmalı.' };
  }
  const title = rawTitle.trim();
  if (title.length === 0) return { success: false, error: 'title boş olamaz.' };
  if (title.length > WIDGET_MAX_TITLE_LENGTH) {
    return {
      success: false,
      error: `title en fazla ${WIDGET_MAX_TITLE_LENGTH} karakter olabilir.`,
    };
  }
  const hasHtml = raw.html !== undefined && raw.html !== null;
  const hasSvg = raw.svg !== undefined && raw.svg !== null;
  if (hasHtml === hasSvg) {
    return { success: false, error: 'html ve svg alanlarından tam biri verilmeli.' };
  }
  const field = hasHtml ? 'html' : 'svg';
  const content = unquoteScalar(hasHtml ? raw.html : raw.svg);
  if (typeof content !== 'string' || content.trim().length === 0) {
    return { success: false, error: `${field} alanı boş olmayan bir metin olmalı.` };
  }
  const bytes = encoder.encode(title).length + encoder.encode(content).length;
  if (bytes > WIDGET_MAX_BYTES) {
    return {
      success: false,
      error: `Widget en fazla ${WIDGET_MAX_BYTES / 1024} KB olabilir (gönderilen: ${Math.ceil(bytes / 1024)} KB).`,
    };
  }
  return { success: true, data: hasHtml ? { title, html: content } : { title, svg: content } };
}

/**
 * Bir araç çağrısı adının Orkestra widget aracı olup olmadığı. Sağlayıcılar MCP araç adını farklı
 * yazar (`mcp__orkestra-widgets__show_widget`, `mcp.orkestra-widgets.show_widget`, ...); ad hem
 * sunucuyu hem aracı içermelidir.
 */
export function isWidgetToolName(name: string | null | undefined): boolean {
  if (!name) return false;
  const unquoted = unquoteScalar(name);
  if (typeof unquoted !== 'string') return false;
  const lower = unquoted.toLowerCase();
  return lower.includes(WIDGET_MCP_SERVER_NAME) && lower.includes(WIDGET_TOOL_NAME);
}

/** MCP çağrısı `server` ve `tool` alanlarını ayrı veriyorsa aynı kural. */
export function isWidgetMcpCall(call: { server?: string; tool: string }): boolean {
  if (call.server !== undefined) {
    return call.server === WIDGET_MCP_SERVER_NAME && call.tool.trim().endsWith(WIDGET_TOOL_NAME);
  }
  return isWidgetToolName(call.tool);
}

/**
 * Antigravity `call_mcp_tool` gibi sarılmış ham girdilerin `orkestra-widgets/show_widget`
 * çağrısı olup olmadığını kontrol eder (`{ ServerName, ToolName, Arguments }`).
 */
export function isWidgetRawInput(rawInput: unknown): boolean {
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
    return isWidgetMcpCall({ server: serverVal.trim(), tool: toolVal.trim() });
  }
  return isWidgetToolName(toolVal);
}

function unwrapWidgetCandidate(rawInput: unknown): unknown {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{')) {
      try {
        return unwrapWidgetCandidate(JSON.parse(trimmed));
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
    return unwrapWidgetCandidate(nested) ?? rawInput;
  }
  return rawInput;
}

/**
 * ACP `rawInput` değerinden widget girdisini çıkarır. Bazı bağdaştırıcılar MCP argümanlarını
 * `{ server, tool, arguments }` ya da `{ ServerName, ToolName, Arguments }` içinde sarar.
 * Doğrulanamayan değer `undefined` döner.
 */
export function extractWidgetInput(rawInput: unknown): TranscriptWidget | undefined {
  const candidate = unwrapWidgetCandidate(rawInput);
  if (!candidate) return undefined;
  const result = validateWidgetInput(candidate);
  return result.success ? result.data : undefined;
}
