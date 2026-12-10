import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { NormalizedEvent } from '@orkestra/core/runtimes/acp/api';
import { parseSubagentToolOutput } from '../../helpers/subagent-output';

/**
 * Claude-specific enrichment of a baseline `NormalizedEvent`.
 *
 * The Claude ACP adapter stamps subagent child updates with
 * `_meta.claudeCode.parentToolUseId` to indicate that a tool call was produced
 * by a nested agent (Task/Agent tool). This function promotes that value to the
 * first-class `parentToolCallId` field so downstream consumers never need to
 * know about `claudeCode`.
 *
 * Returns the original update object unchanged when:
 * - The update is not a `tool_call` or `tool_update`.
 * - The vendor field is absent or not a string.
 */
export function enrichClaudeUpdate(update: NormalizedEvent, raw: SessionUpdate): NormalizedEvent {
  if (update.kind === 'message' && update.role === 'user') {
    const text = update.text.trim();
    if (isLocalCommandChunk(text)) return { kind: 'ignored' };
    const notification = parseTaskNotification(text);
    if (notification) {
      return {
        kind: 'subagent_update',
        agentId: notification.taskId,
        ...(notification.toolUseId ? { toolCallId: notification.toolUseId } : {}),
        status: notification.status,
        summary: notification.summary,
        outputFile: notification.outputFile,
      };
    }
    return update;
  }

  if (update.kind !== 'tool_call' && update.kind !== 'tool_update') return update;
  const normalizedUpdate =
    update.kind === 'tool_update' && isCommandDescriptionEcho(update, raw)
      ? withoutOutputText(update)
      : update;

  const parentToolUseId = (
    raw._meta as { claudeCode?: { parentToolUseId?: unknown } } | null | undefined
  )?.claudeCode?.parentToolUseId;

  const parentPatch =
    typeof parentToolUseId === 'string' ? { parentToolCallId: parentToolUseId } : {};
  const outputPatch =
    normalizedUpdate.outputText === undefined && rawOutputText(raw) !== undefined
      ? { outputText: rawOutputText(raw)! }
      : {};

  if (claudeToolName(raw) === 'Agent') {
    const asyncLaunch = parseAsyncLaunch(raw);
    const rawPrompt = (
      raw as { rawInput?: { prompt?: unknown; subagent_type?: unknown; model?: unknown } }
    ).rawInput;
    const prompt = typeof rawPrompt?.prompt === 'string' ? rawPrompt.prompt : undefined;
    const role = typeof rawPrompt?.subagent_type === 'string' ? rawPrompt.subagent_type : undefined;
    const model = typeof rawPrompt?.model === 'string' ? rawPrompt.model : undefined;
    const rawAgentOutput =
      !asyncLaunch &&
      (normalizedUpdate.status === 'completed' || normalizedUpdate.status === 'failed')
        ? rawText(raw).trim()
        : '';
    const agentSummary = rawAgentOutput
      ? rawAgentOutput.length > 16000
        ? `${rawAgentOutput.slice(0, 15999)}…`
        : rawAgentOutput
      : undefined;
    return {
      kind: 'subagent',
      operation: normalizedUpdate.kind === 'tool_call' ? 'start' : 'update',
      toolCallId: normalizedUpdate.toolCallId,
      title: asyncLaunch?.description ?? normalizedUpdate.title ?? 'Agent',
      status: asyncLaunch ? 'in_progress' : (normalizedUpdate.status ?? null),
      parentToolCallId: parentPatch.parentToolCallId ?? normalizedUpdate.parentToolCallId,
      inputSummary: agentInputSummary(raw),
      ...(agentSummary ? { summary: agentSummary } : {}),
      ...(asyncLaunch ? { background: true } : {}),
      ...(asyncLaunch?.agentId !== undefined ? { agentId: asyncLaunch.agentId } : {}),
      ...(asyncLaunch?.outputFile !== undefined ? { outputFile: asyncLaunch.outputFile } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(role !== undefined ? { role } : {}),
      provider: 'claude',
      ...(model !== undefined ? { model } : {}),
    };
  }

  if (normalizedUpdate.kind === 'tool_update' && claudeToolName(raw) === 'SendMessage') {
    const resumedAgentId =
      normalizedUpdate.status === 'completed' ? parseResumedAgentId(raw) : undefined;
    if (resumedAgentId) {
      return {
        ...normalizedUpdate,
        ...parentPatch,
        ...outputPatch,
        resumesAgentId: resumedAgentId,
      };
    }
  }

  const toolName =
    claudeToolName(raw) || (normalizedUpdate.kind === 'tool_call' ? normalizedUpdate.title : '');
  const parsedSubagentOut = parseSubagentToolOutput(
    raw,
    normalizedUpdate.kind === 'tool_update' ? normalizedUpdate.outputText : undefined
  );
  if (
    (toolName && /(?:^|__|[:/])run_subagent$/i.test(toolName)) ||
    (normalizedUpdate.kind === 'tool_update' && Boolean(parsedSubagentOut?.runId))
  ) {
    const rawInput = (
      raw as {
        rawInput?: {
          provider?: unknown;
          model?: unknown;
          effort?: unknown;
          role?: unknown;
          prompt?: unknown;
        };
      }
    ).rawInput;
    const prompt = typeof rawInput?.prompt === 'string' ? rawInput.prompt : undefined;
    const role =
      (typeof rawInput?.role === 'string' && rawInput.role.trim() ? rawInput.role : undefined) ??
      parsedSubagentOut?.role;
    const provider =
      (typeof rawInput?.provider === 'string' && rawInput.provider.trim()
        ? rawInput.provider
        : undefined) ?? parsedSubagentOut?.provider;
    const model =
      (typeof rawInput?.model === 'string' && rawInput.model.trim() ? rawInput.model : undefined) ??
      parsedSubagentOut?.model;
    const effort =
      (typeof rawInput?.effort === 'string' && rawInput.effort.trim()
        ? rawInput.effort
        : undefined) ?? parsedSubagentOut?.effort;
    const status = parsedSubagentOut?.ok === false ? 'failed' : (normalizedUpdate.status ?? null);
    return {
      kind: 'subagent',
      operation: normalizedUpdate.kind === 'tool_call' ? 'start' : 'update',
      toolCallId: normalizedUpdate.toolCallId,
      title: role || model || (normalizedUpdate.kind === 'tool_call' ? 'Alt Ajan' : ''),
      status,
      parentToolCallId: parentPatch.parentToolCallId ?? normalizedUpdate.parentToolCallId,
      ...(parsedSubagentOut?.runId ? { agentId: parsedSubagentOut.runId } : {}),
      ...(prompt ? { prompt, inputSummary: prompt.slice(0, 140) } : {}),
      ...(role ? { role } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(parsedSubagentOut?.summary ? { summary: parsedSubagentOut.summary } : {}),
      ...(parsedSubagentOut?.activities ? { activities: parsedSubagentOut.activities } : {}),
    };
  }

  const keepAwake = keepAwakeOf(toolName, raw);
  const keepAwakePatch = keepAwake ? { keepAwake } : {};
  if (!parentPatch.parentToolCallId && outputPatch.outputText === undefined && !keepAwake)
    return normalizedUpdate;
  return { ...normalizedUpdate, ...parentPatch, ...outputPatch, ...keepAwakePatch };
}

/** Planlanan uyanmadan sonra ajanın yanıtı başlatması için bırakılan pay. */
const KEEP_AWAKE_GRACE_MS = 2 * 60_000;

/**
 * Claude'un süreç bırakmadan kendini ileride uyandıran araçları (`/loop` → `ScheduleWakeup`,
 * oturum içi `CronCreate`). Oturum erken uyutulursa bu planlar Claude süreciyle birlikte kaybolur.
 */
export function keepAwakeOf(
  toolName: string,
  raw: SessionUpdate
): { ms: number | null } | undefined {
  const input = (raw as { rawInput?: unknown }).rawInput;
  if (!input || typeof input !== 'object') return undefined;
  if (toolName === 'ScheduleWakeup') {
    const record = input as { stop?: unknown; delaySeconds?: unknown };
    if (record.stop === true) return { ms: 0 };
    if (typeof record.delaySeconds !== 'number' || !Number.isFinite(record.delaySeconds))
      return undefined;
    return { ms: Math.max(0, record.delaySeconds) * 1000 + KEEP_AWAKE_GRACE_MS };
  }
  if (toolName === 'CronCreate') return { ms: null };
  return undefined;
}

type ClaudeMeta = {
  claudeCode?: {
    parentToolUseId?: unknown;
    toolName?: unknown;
    toolResponse?: unknown;
  };
};

type AsyncLaunch = {
  agentId: string;
  outputFile?: string;
  description?: string;
};

type TaskNotification = {
  taskId: string;
  toolUseId?: string;
  outputFile?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  summary?: string;
};

function claudeMeta(raw: SessionUpdate): ClaudeMeta['claudeCode'] | undefined {
  return (raw._meta as ClaudeMeta | null | undefined)?.claudeCode;
}

function claudeToolName(raw: SessionUpdate): string | null {
  const toolName = claudeMeta(raw)?.toolName;
  return typeof toolName === 'string' ? toolName : null;
}

function agentInputSummary(raw: SessionUpdate): string | undefined {
  const input = (raw as { rawInput?: { description?: unknown } }).rawInput;
  return typeof input?.description === 'string' ? input.description : undefined;
}

function isCommandDescriptionEcho(
  update: Extract<NormalizedEvent, { kind: 'tool_update' }>,
  raw: SessionUpdate
): boolean {
  if (raw.sessionUpdate !== 'tool_call_update') return false;
  const rawUpdate = raw as unknown as {
    title?: unknown;
    kind?: unknown;
    content?: unknown;
    rawInput?: { command?: unknown; description?: unknown } | null;
    rawOutput?: unknown;
  };
  const command = rawUpdate.rawInput?.command;
  const description = rawUpdate.rawInput?.description;
  return (
    rawUpdate.kind === 'execute' &&
    typeof command === 'string' &&
    typeof description === 'string' &&
    rawUpdate.title === command &&
    rawUpdate.rawOutput == null &&
    singleTextContent(rawUpdate.content) === description &&
    update.inputSummary === description &&
    update.outputText === description
  );
}

function singleTextContent(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = content[0] as { type?: unknown; content?: unknown };
  if (block.type !== 'content' || !block.content || typeof block.content !== 'object')
    return undefined;
  const payload = block.content as { type?: unknown; text?: unknown };
  return payload.type === 'text' && typeof payload.text === 'string' ? payload.text : undefined;
}

function withoutOutputText(
  update: Extract<NormalizedEvent, { kind: 'tool_update' }>
): Extract<NormalizedEvent, { kind: 'tool_update' }> {
  const result = { ...update };
  delete result.outputText;
  return result;
}

function parseAsyncLaunch(raw: SessionUpdate): AsyncLaunch | null {
  const response = claudeMeta(raw)?.toolResponse as
    | {
        isAsync?: unknown;
        status?: unknown;
        agentId?: unknown;
        outputFile?: unknown;
        description?: unknown;
      }
    | null
    | undefined;
  if (
    response?.isAsync === true &&
    response.status === 'async_launched' &&
    typeof response.agentId === 'string'
  ) {
    return {
      agentId: response.agentId,
      ...(typeof response.outputFile === 'string' ? { outputFile: response.outputFile } : {}),
      ...(typeof response.description === 'string' ? { description: response.description } : {}),
    };
  }

  const text = rawText(raw);
  if (!text.includes('Async agent launched successfully.')) return null;
  const agentId = /^agentId:\s+([^\s]+)/m.exec(text)?.[1];
  if (!agentId) return null;
  const outputFile = /^output_file:\s+(.+)$/m.exec(text)?.[1]?.trim();
  return {
    agentId,
    ...(outputFile ? { outputFile } : {}),
  };
}

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `SendMessage` bitmiş bir alt ajanı yeniden başlattıysa o ajanın tam kimliği. Claude sonucu
 * `{ success, message: "Resuming agent <kısa kimlik>", resumedAgentId }` biçiminde döner; canlı
 * akışta `_meta.claudeCode.toolResponse`, geçmiş yeniden oynatılırken yalnızca metin olarak gelir.
 * Hâlâ çalışan ajana giden mesaj ("Message queued for delivery …") `resumedAgentId` taşımaz.
 */
export function parseResumedAgentId(raw: SessionUpdate): string | undefined {
  const fromResponse = resumedAgentIdOf(claudeMeta(raw)?.toolResponse);
  if (fromResponse) return fromResponse;
  const text = rawText(raw);
  if (!text.includes('resumedAgentId')) return undefined;
  for (const candidate of text.split('\n')) {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const id = resumedAgentIdOf(JSON.parse(trimmed));
      if (id) return id;
    } catch {
      // Metin JSON değil; diğer satırlara bak.
    }
  }
  return undefined;
}

function resumedAgentIdOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { success?: unknown; resumedAgentId?: unknown };
  if (record.success === false) return undefined;
  const id = record.resumedAgentId;
  return typeof id === 'string' && AGENT_ID_RE.test(id) ? id : undefined;
}

function rawText(raw: SessionUpdate): string {
  const parts: string[] = [];
  const content = (raw as { content?: unknown; rawOutput?: unknown }).content;
  collectText(content, parts);
  collectText((raw as { rawOutput?: unknown }).rawOutput, parts);
  return parts.join('\n');
}

function rawOutputText(raw: SessionUpdate): string | undefined {
  const rawOutput = (raw as { rawOutput?: unknown }).rawOutput;
  return typeof rawOutput === 'string' && rawOutput.length > 0 ? rawOutput : undefined;
}

function collectText(value: unknown, parts: string[]): void {
  if (typeof value === 'string') {
    parts.push(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, parts);
    return;
  }
  const maybeText = (value as { text?: unknown }).text;
  if (typeof maybeText === 'string') parts.push(maybeText);
  collectText((value as { content?: unknown }).content, parts);
}

function isLocalCommandChunk(text: string): boolean {
  return text.startsWith('<local-command-') || text.includes('<command-name>');
}

export function parseTaskNotification(text: string): TaskNotification | null {
  // Bildirim doğrudan ya da bir `<system-reminder>` sarmalayıcısının içinde gelebilir; kullanıcının
  // kendi mesajında etiketi alıntılaması bildirim sayılmaz.
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<task-notification>') && !trimmed.startsWith('<system-reminder>'))
    return null;
  if (!trimmed.includes('<task-notification>')) return null;
  const taskId = getTag(text, 'task-id');
  // Aynı görevin sonraki bildirimlerinde `tool-use-id` bulunmayabilir.
  const toolUseId = getTag(text, 'tool-use-id');
  if (!taskId) return null;
  return {
    taskId,
    ...(toolUseId ? { toolUseId } : {}),
    status: toNotificationStatus(getTag(text, 'status')),
    ...(getTag(text, 'output-file') ? { outputFile: getTag(text, 'output-file')! } : {}),
    ...(getTag(text, 'summary') ? { summary: getTag(text, 'summary')! } : {}),
  };
}

function getTag(text: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return match?.[1]?.trim() ?? null;
}

function toNotificationStatus(
  status: string | null
): 'pending' | 'in_progress' | 'completed' | 'failed' {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
    case 'killed':
    case 'stopped':
    case 'cancelled':
      // Durdurulan görev de sonlanmıştır; "çalışıyor" olarak kalmamalı.
      return 'failed';
    case 'pending':
      return 'pending';
    default:
      return 'in_progress';
  }
}
