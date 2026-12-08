import type { SessionConfigState } from '#runtimes/acp/api';

function checklistToolHint(providerId: string): string {
  switch (providerId) {
    case 'antigravity':
      return 'update_steps';
    case 'claude':
    case 'glm':
    case 'qwen-colab':
      return 'TodoWrite (or TaskCreate/TaskUpdate, or mcp orkestra-extras update_steps)';
    case 'codex':
      return 'update_plan (or mcp orkestra-extras update_steps)';
    case 'kimi':
      return 'SetTodoList (or mcp orkestra-extras update_steps)';
    case 'opencode':
      return 'todowrite (or mcp orkestra-extras update_steps)';
    case 'gemini':
      return 'write_todos (or mcp orkestra-extras update_steps)';
    default:
      return 'orkestra-extras update_steps (or your built-in todo/plan tracking tool)';
  }
}

function buildLiveProgressGuidance(providerId: string): string {
  const toolHint = checklistToolHint(providerId);
  return (
    'For multi-step or tool-using requests, keep the user updated live with a warm, concise, direct progress flow in the user’s language: ' +
    'emit one short, friendly sentence right before your first tool call saying what you are starting, ' +
    'and one brief progress update at each meaningful phase transition (discovery, edit, verification) in the same turn alongside tool calls — ' +
    `for any task with 2+ concrete steps (code edits, debugging, builds, research, or multi-tool work), you MUST maintain a live checklist in the chat UI using ${toolHint}: ` +
    'post 3–8 short imperative steps up front in the user’s language with the first step marked in_progress and the rest pending, ' +
    'and update the checklist as each step completes (completed) and the next moves to in_progress until every step is completed — ' +
    'never spend an extra text-only turn, do not stall in silent reasoning before initial inspection, and skip preambles and checklists for simple direct questions. ' +
    'Writing style (STRICT, applies to BOTH live progress updates and final replies): ' +
    'write in plain, natural, everyday language for a non-technical reader unless the user explicitly asks for code, filenames, or technical details; ' +
    'NEVER scatter raw filenames, file paths, URL routes, function/variable names, CSS/SQL snippets, or inline-code backtick boxes into progress updates or ordinary replies ' +
    '(explain what you are checking or changing in plain words instead of quoting filenames, routes, or variable names in backticks); ' +
    'reserve inline backticks strictly for an exact command the user needs to run or a single path/identifier the user explicitly asked for; ' +
    'lead final replies with the outcome in 1–2 short sentences, use at most 3–5 concise flat bullets if needed, and avoid nested lists, walls of bold text, and heavy report headings.'
  );
}

/**
 * Tüm ACP sağlayıcıları (Antigravity, Claude, Codex, Grok, Kimi, OpenCode, GLM, Hermes vb.)
 * için canlı ara bildirim ve adım adım planlayıcı (checklist) talimatı üretir.
 * Slash komutlarına eklenmez.
 */
export function liveProgressInstructions(
  providerId: string,
  _config: Pick<SessionConfigState, 'modelOptions'>,
  prompt: string
): string | undefined {
  if (!providerId || !prompt.trim()) return undefined;
  // ACP bağdaştırıcısı slash komutunu birden fazla metin bloğuyla reddedebilir.
  if (/^\s*\/[a-z][\w-]*(?:\s|$)/i.test(prompt)) return undefined;

  return buildLiveProgressGuidance(providerId);
}

/** Geriye dönük uyumluluk için takma ad. */
export const antigravityLiveProgressInstructions = liveProgressInstructions;
