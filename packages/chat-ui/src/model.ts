import type {
  AcpPermissionRequest,
  PlanEntryPriority,
  PlanEntryStatus,
  PlanState,
  ToolNode,
  ToolStatus,
  TranscriptArtifact,
  TranscriptItem,
  TranscriptMessage,
  TranscriptThinking,
  TranscriptTurn,
  TranscriptTurnOutcome,
} from '@orkestra/core/runtimes/acp/api/client';

export type {
  AcpPermissionRequest,
  PlanEntryPriority,
  PlanEntryStatus,
  PlanState,
  ToolNode,
  ToolStatus,
  TranscriptItem,
  TranscriptMessage,
  TranscriptThinking,
  TranscriptTurn,
  TranscriptTurnOutcome,
};

export type ChatRole = 'user' | 'assistant' | 'thought';

export type ThinkingStatus = 'thinking' | 'done';

/**
 * An image attachment shown as a thumbnail at the top of a user message bubble.
 *
 * `dataUrl` carries the inline image for display; when it is absent (the source
 * content could not be resolved, e.g. on reload when the agent did not replay
 * the bytes) the renderer shows a neutral fallback tile instead.
 */
export type ChatImageAttachment = {
  mimeType?: string;
  id: string;
  name: string;
  /** Data URL for inline display; absent when content can't be resolved -> fallback tile. */
  dataUrl?: string;
};

export type ChatMessage = {
  kind: 'message';
  id: string;
  seq?: number;
  /** Prompt this user message was submitted as; host features (rewind) key off it. */
  promptId?: string;
  role: ChatRole;
  /** Markdown source text. */
  text: string;
  /** Epoch-ms timestamp when this message was created. */
  createdAt?: number;
  /** Completed turn work duration (ms), stamped on the terminal assistant reply. */
  turnDurationMs?: number;
  artifacts?: TranscriptArtifact[];
  /** True while the agent is still writing to this message. */
  streaming?: boolean;
  /** Image attachments rendered as a thumbnail strip above the text (user messages). */
  attachments?: ChatImageAttachment[];
  /**
   * Set (by the segmenter, from `ChatCommands.systemNotice`) on a user-role message the host
   * application sent on its own. Rendered as a one-line notice; the full text opens on demand.
   */
  notice?: ChatMessageNotice;
};

export type ChatMessageNotice = {
  /** Short, honest one-line description shown instead of the full text. */
  label: string;
};

export type ChatToolCall = {
  kind: 'tool';
  id: string;
  name: string;
  status: ToolStatus;
  awaitingPermission?: boolean;
  /** Optional failure message shown in the error icon's native tooltip. */
  error?: string;
  /** Short one-line synopsis shown alongside the tool name. */
  inputSummary?: string;
  /** Id of the parent tool call (for hierarchical rendering). */
  parentId?: string;
};

/** `unknown`: the agent was still running when last seen and nothing reported how it ended. */
export type SubagentPhase = 'spawning' | 'running' | 'completed' | 'failed' | 'unknown';

export type SubagentSource = 'subagent' | 'orchestra-worker';

export type ChatSubagentToolCall = {
  kind: 'subagent';
  id: string;
  name: string;
  status: ToolStatus;
  phase: SubagentPhase;
  agentId?: string;
  background?: boolean;
  awaitingPermission?: boolean;
  /** Optional failure message shown in the failed state tooltip. */
  error?: string;
  /** Id of the parent tool call (for hierarchical rendering). */
  parentId?: string;
  /** ACP tool call id; hosts use it to locate the sub-agent's activity. */
  toolCallId?: string;
  /** 'subagent' for provider-native sub-agents, 'orchestra-worker' for Orkestra workers. */
  source?: SubagentSource;
};

/**
 * A thinking / reasoning row produced by the agent before it replies.
 *
 * While `status === 'thinking'` the row shows a fixed-height streaming window
 * with the tail of the reasoning text truncated/faded at the top.
 * When `status === 'done'` the row collapses to a "Thought for {duration}s"
 * header that can be expanded to reveal the full reasoning text.
 */
export type ChatThinking = {
  kind: 'thinking';
  id: string;
  seq?: number;
  segmentId?: string;
  status: ThinkingStatus;
  text: string;
  startedAt: number;
  durationMs?: number;
};

/**
 * Presentation-only group for two or more adjacent reasoning segments.
 *
 * The source transcript keeps each segment as an independent `ChatThinking`
 * item. The flattening pass wraps adjacent siblings so the renderer can offer
 * one disclosure control without losing protocol ordering or segment data.
 */
export type ThinkingGroupItem = {
  kind: 'thinking-group';
  /** Synthetic parent id; child thinking rows retain their own disclosure ids. */
  id: string;
  steps: readonly ChatThinking[];
};

/** ACP tool-call categories that represent file operations. */
export type FileOpKind = 'read' | 'edit' | 'delete' | 'move';

/** A single file touched by a file-operation tool call. */
export type FileOp = {
  path: string;
  line?: number;
};

/**
 * A file-operation tool call row (read / edit / delete / move).
 *
 * Single file (ops.length <= 1): renders as an inline one-liner, e.g. "Read foo.tsx".
 * Multiple files (ops.length > 1): renders as a collapsible header "Read 2 files ›"
 * that expands to a per-file list. While `status === 'running'` the collapsed
 * header shows a fixed-height streaming preview window (like ChatThinking).
 *
 * Collapse semantics are inverted: the stored "collapsed" bool means "expanded"
 * (same convention as ChatThinking).
 */
export type ChatFileOpToolCall = {
  kind: 'file-op';
  id: string;
  op: FileOpKind;
  status: ToolStatus;
  awaitingPermission?: boolean;
  /** Optional failure message shown in the error icon's native tooltip. */
  error?: string;
  /** Accumulating list of files touched. Replaced (not appended) on each update. */
  ops: FileOp[];
  /** Id of the parent tool call (for hierarchical rendering). */
  parentId?: string;
};

/**
 * An execute tool call row — ACP `kind: 'execute'` commands (e.g. Bash).
 *
 * Rendered as a collapsible card. The header shows `inputSummary` when the
 * provider supplied one, otherwise the first command line. The body (command
 * and output) is hidden until the user expands the row, in every status; a
 * running row only shimmers its header.
 */
export type ChatExecute = {
  kind: 'execute';
  id: string;
  /** The shell command, e.g. "ls -a". Empty string until the command-bearing update arrives. */
  command: string;
  /** Optional provider-supplied purpose shown as the execute card title. */
  inputSummary?: string;
  /**
   * Tool output as retained lines. For live terminal output this is the
   * client store's identity-stable array (mutated in place across flushes);
   * for static tool output it is a memoized split of the final text.
   */
  outputLines?: readonly string[];
  /** True when earlier output was dropped upstream (agent ring or client cap). */
  outputTruncated?: boolean;
  /** Bumped per live-output flush; lets consumers detect changes despite the stable array identity. */
  outputVersion?: number;
  status: ToolStatus;
  awaitingPermission?: boolean;
  /** Optional failure message shown in the error icon's native tooltip. */
  error?: string;
  /** Start time (epoch ms) — used to derive the live timer and frozen duration. */
  startedAt: number;
  /** Frozen duration once status flips to 'done'. Absent when data is unavailable. */
  durationMs?: number;
  /** ACP terminal id backing live output, when the command runs in a terminal. */
  terminalId?: string;
  /** Id of the parent tool call (for hierarchical rendering). */
  parentId?: string;
};

/**
 * Live terminal output as held by the client-side line log store.
 *
 * `lines` is identity-stable across flushes (the store mutates it in place);
 * `version` is bumped once per flush so consumers can detect changes without
 * comparing content. `truncated` collapses at presentation: it is true when
 * output was dropped anywhere upstream (agent-side ring buffer or the client
 * store's byte cap) — the UI never distinguishes the two.
 */
export type TerminalOutputSnapshot = {
  readonly lines: readonly string[];
  readonly truncated: boolean;
  readonly version: number;
};

/**
 * A diff preview row — produced by ACP `kind: 'edit'` tool calls.
 *
 * Renders a compact, non-scrollable preview of the first changed region
 * (capped at 12 lines with ±1 context), with syntax + diff highlighting.
 * One `ChatDiff` is created per changed file within a single tool call.
 *
 * `oldText` is the replaced region (old_string). `null` means a new file —
 * all `newText` lines are additions.
 */
export type ChatDiff = {
  kind: 'diff';
  /** `${toolCallId}:${path}` — unique per file within a tool call. */
  id: string;
  /** Full path; basename and extension derived in the component. */
  path: string;
  /** The replaced region, or null for new files. */
  oldText: string | null;
  newText: string;
  status: ToolStatus;
  awaitingPermission?: boolean;
  /** Optional failure message shown in the error icon's native tooltip. */
  error?: string;
  /** Id of the parent tool call (for hierarchical rendering). */
  parentId?: string;
};

/**
 * Resolved addressing target for a resource link.
 *
 * `workspace-file` — the URI resolves to a file inside the current workspace;
 *   `path` is the workspace-relative or absolute path, ready for the editor.
 * `external` — an http(s) URL or other browser-openable resource.
 * `opaque` — a custom MCP server scheme the client cannot resolve locally.
 */
export type ResourceTarget =
  | { kind: 'workspace-file'; path: string }
  | { kind: 'external'; url: string }
  | { kind: 'opaque' };

/**
 * A resource-link row — produced by ACP `resource_link` content blocks inside
 * agent messages, emitted as a standalone row (split from the surrounding message).
 *
 * The `target` is pre-resolved by the desktop enrichment transform before the
 * item enters chat-ui, so the renderer stays transport-agnostic.
 *
 * Renders as a compact card: mime icon, `title ?? name`, secondary line
 * derived from `target` (path / host / scheme), and optional size.
 * Clicking a `workspace-file` target opens it in the editor.
 */
export type ChatResourceLink = {
  kind: 'resource-link';
  id: string;
  /** Original ACP URI, preserved for display and copy. */
  uri: string;
  /** Required resource name. */
  name: string;
  /** Optional human-friendly label (preferred for display over `name`). */
  title?: string;
  /** Optional one-line description shown below the title. */
  description?: string;
  /** MIME type hint; drives the file-type icon. */
  mimeType?: string;
  /** File size in bytes; shown when present. */
  size?: number;
  /** Pre-resolved addressing target. */
  target: ResourceTarget;
  status?: ToolStatus;
  /** Optional failure message shown in the error icon's native tooltip. */
  error?: string;
};

/** Lifecycle status of a single plan entry. Mirrors ACP `PlanEntryStatus`. */
/**
 * A single task entry within an agent execution plan.
 *
 * `content` is a markdown-capable description of the task.
 * `status` and `priority` mirror the ACP `PlanEntry` schema.
 */
export type ChatPlanEntry = {
  content: string;
  status: PlanEntryStatus;
  priority: PlanEntryPriority;
};

/**
 * An agent execution plan row — produced by ACP `plan` / `plan_update` session updates.
 *
 * Renders as a collapsible checklist (collapsed by default to a capped preview
 * window; click the header to expand the full list). Each entry shows a status
 * glyph (○ / ◐ / ●) and its markdown content (wrapped text). The plan replaces
 * its entries wholesale on each ACP update.
 *
 * While `streaming` is true, entries are still being appended: the collapsed
 * preview auto-scrolls to the newest task and the header shimmers. Cleared on
 * turn completion.
 */
export type ChatPlan = {
  kind: 'plan';
  id: string;
  entries: ChatPlanEntry[];
  /** The owning turn has closed; its last reported step is historical. */
  turnEnded?: boolean;
  /** True while tasks are still being appended (drives preview auto-scroll + shimmer). */
  streaming?: boolean;
  /** Pano gibi dar yüzeylerde tek satırlık açılır-kapanır kompakt görünüm kullanılır. */
  compact?: boolean;
};

export type WorkingItem = {
  kind: 'working';
  id: string;
  /** Epoch-ms start time of the active turn for live elapsed work timer. */
  startedAt?: number;
};

export type TurnOutcomeItem = {
  kind: 'turn-outcome';
  id: string;
  outcome: TranscriptTurnOutcome;
};

export type ChatHandoffDivider = {
  kind: 'handoff-divider';
  id: string;
  fromProviderId: string;
  fromLabel: string;
  toProviderId: string;
  toLabel: string;
  pending?: boolean;
};

export type ToolCallVisibility = 'showAll' | 'hideSuccessful' | 'hideAll' | 'zen';

export type TurnFoldTone = 'worked' | 'stopped' | 'continued';

/**
 * Completed-turn fold disclosure row (adapted from T3 Code's `TurnFoldTimelineRow`).
 * Collapses intermediate assistant updates, thinking blocks, and completed tool calls
 * above the terminal assistant reply into a single expandable summary line.
 */
export type TurnFoldItem = {
  kind: 'turn-fold';
  id: string;
  turnId: string;
  tone: TurnFoldTone;
  durationMs?: number;
  intermediateMessageCount: number;
  toolStepCount: number;
  thinkingCount: number;
  expanded: boolean;
  completedAt?: number;
};

/**
 * Unread/visit watermark divider inserted after the last-seen turn.
 */
export type VisitWatermarkItem = {
  kind: 'visit-watermark';
  id: string;
  label?: string;
};

export type ActivityItem = {
  kind: 'activity';
  id: string;
  steps: readonly (ChatThinking | ToolNode)[];
  /** Aktif turda son adım tamamlanıp bir sonraki model yanıtı beklenirken tek satırı canlı tutar. */
  pending?: boolean;
};

export type SyntheticItem =
  | ActivityItem
  | ThinkingGroupItem
  | WorkingItem
  | TurnOutcomeItem
  | TurnFoldItem
  | VisitWatermarkItem;

export type ChatItem =
  | TranscriptItem
  | ChatMessage
  | ChatToolCall
  | ChatSubagentToolCall
  | ChatThinking
  | ChatFileOpToolCall
  | ChatExecute
  | ChatDiff
  | ChatResourceLink
  | ChatPlan
  | ChatHandoffDivider;

export type PrefixTranscriptTurn = Omit<TranscriptTurn, 'items'> & {
  providerId?: string;
  items: readonly ChatItem[];
};
