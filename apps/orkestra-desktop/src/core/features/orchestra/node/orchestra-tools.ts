/** Şefe MCP üzerinden sunulan araçların JSON Schema tanımları. */
export const ORCHESTRA_TOOLS = [
  {
    name: 'list_agents',
    description:
      'List the worker agents this orchestra may use, with routing profiles (strengths, best roles, cost, speed), selectable models, current load, remaining subscription capacity and success stats observed in earlier runs. Call this before deciding who does what.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'spawn_agent',
    description:
      'Start a new worker agent in its own conversation (in its own isolated Git worktree branch when isolation is enabled, or in the shared task worktree) and give it a task. Returns immediately with a worker_id; the worker runs in the background. Before the first spawn, tell the user your dispatch plan (subtask, agent, model, reason, and why this many workers). Spawn all independent subtasks before waiting. The brief must be self-contained: the worker cannot see this conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Optional agent id from list_agents. Omit to use the conductor provider.',
        },
        task: {
          type: 'string',
          description:
            'Self-contained brief: goal, context and file paths, files it owns, files it must not touch, constraints and definition of done.',
        },
        title: { type: 'string', description: 'Short label shown on the worker conversation.' },
        difficulty: {
          type: 'string',
          enum: ['trivial', 'standard', 'hard', 'critical'],
          description:
            'How hard this subtask is. trivial: mechanical edits, renames, simple lookups. standard: well-specified feature or tests. hard: complex feature, tricky bug, algorithm, multi-file change. critical: architecture, security, data-loss risk, cross-cutting refactor, final integration or review. Helps choose a model for an alternate provider.',
        },
        model: {
          type: 'string',
          description:
            'Optional model id from list_agents. Omit to inherit the conductor model or use the recommended model for an alternate provider.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'max'],
          description:
            'Optional fallback when the conductor reasoning effort is unknown. Worker effort is capped at high.',
        },
        role: {
          type: 'string',
          description: 'Role such as implementer, reviewer, explorer or test author.',
        },
        team_role: {
          type: 'string',
          enum: ['worker', 'verifier', 'scribe'],
          description:
            'Blueprint role tier. In Agent Team Blueprint mode: "worker" routes to the fast half-price parallel worker model, "verifier" routes to the independent read-only verifier model, and "scribe" routes to the cheapest learning-loop model.',
        },
        owned_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Explicit file/directory ownership globs (e.g. ["src/api/**"]). Active sibling workers cannot overlap on owned paths, and off-limits paths (.env, secrets/, migrations/) are blocked.',
        },
        read_only: {
          type: 'boolean',
          description:
            'Mark worker strictly read-only (automatically true for verifier). Read-only agents must never edit files or mutate Git state.',
        },
        proof_commands: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Proof commands (e.g. ["npm test", "tsc --noEmit"]) that must pass before the task can be marked done.',
        },
        reason: {
          type: 'string',
          description:
            'Why this agent and model fit this subtask better than the alternatives (one sentence, in the user language).',
        },
        description: {
          type: 'string',
          description:
            'One line shown to the user in the tool row, in the user language: "<agent> · <model> · <difficulty> — <subtask>".',
        },
      },
      required: ['task', 'title', 'difficulty', 'reason', 'description'],
      additionalProperties: false,
    },
  },
  {
    name: 'message_agent',
    description:
      'Send a follow-up instruction to an existing worker. It keeps its previous context. Use it for corrections, next steps or review feedback; then wait_for_agents again.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string' },
        message: { type: 'string' },
        description: {
          type: 'string',
          description:
            'One line shown to the user, in the user language: "<worker> — <instruction>".',
        },
      },
      required: ['worker_id', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for_agents',
    description:
      'Wait until workers finish their current task and return their final reports. mode "all" waits for every listed worker, "any" returns as soon as one finishes. Returns early when timeout_seconds elapses; call again if complete is false. Omit worker_ids to wait for every worker that has a task. Finished statuses: done, error, cancelled and lost. lost means Orkestra could not determine the outcome (session closed or restarted, conversation deleted, turn interrupted); the error explains why and any partial report is included.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_ids: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['all', 'any'] },
        timeout_seconds: {
          type: 'number',
          description: 'Default 50, maximum 600. Keep it under your MCP tool timeout.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_agent_result',
    description:
      "Get a worker's status (running, awaiting-permission, done, error, cancelled or lost) and the final report of its latest task. Set full=true for an untruncated report.",
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string' },
        full: { type: 'boolean' },
      },
      required: ['worker_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_workers',
    description: 'List every worker spawned by this orchestra with its agent, model and status.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cancel_agent',
    description:
      "Stop a worker's running turn: its queued instructions are dropped, the turn is cancelled and, if the provider does not stop, the worker session is terminated. The worker is marked cancelled and can be reused with message_agent.",
    inputSchema: {
      type: 'object',
      properties: { worker_id: { type: 'string' } },
      required: ['worker_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_post',
    description:
      'Post a short coordination update, brief, question, or result to the shared Orchestra message board visible to the conductor, all parallel workers, and the user.',
    inputSchema: {
      type: 'object',
      properties: {
        author: { type: 'string', description: 'Optional sender label (defaults to conductor or worker title).' },
        to: { type: 'string', description: 'Optional target worker title or "all".' },
        kind: { type: 'string', enum: ['brief', 'update', 'question', 'result'] },
        text: { type: 'string', description: 'Concise coordination message.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'board_read',
    description: 'Read messages posted to the shared Orchestra message board by the conductor, workers, or user.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Maximum recent messages to return (default 30).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'merge_worker',
    description:
      'Safely merge an isolated worker Git worktree branch back into the main task worktree and optionally clean up the temporary worktree. Aborts cleanly if there is a conflict.',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string' },
        cleanup: {
          type: 'boolean',
          description: 'Remove the temporary worker worktree and branch after a clean merge (default true).',
        },
      },
      required: ['worker_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'merge_all_workers',
    description:
      'Safely merge every pending isolated worker Git worktree branch into the main task worktree one by one and optionally clean up merged temporary worktrees. Conflicted branches abort cleanly and stay untouched for manual resolution.',
    inputSchema: {
      type: 'object',
      properties: {
        cleanup: {
          type: 'boolean',
          description: 'Remove merged temporary worker worktrees and branches (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'record_verdict',
    description:
      'Record the independent read-only verifier verdict for the proof gate (no_done_while_red). Call with verdict="accept" only after proof commands pass, or verdict="reject" with concrete fix notes (enforces max fix rounds).',
    inputSchema: {
      type: 'object',
      properties: {
        verdict: {
          type: 'string',
          enum: ['accept', 'reject'],
          description: 'Final proof-gate verdict from the independent verifier.',
        },
        summary: {
          type: 'string',
          description:
            'Concise proof summary (e.g. "42/42 tests pass, typecheck clean, 0 regressions").',
        },
        fix_notes: {
          type: 'string',
          description: 'Required when verdict="reject": exact file/line findings for the owning worker.',
        },
      },
      required: ['verdict', 'summary'],
      additionalProperties: false,
    },
  },
] as const;

export const ORCHESTRA_BLUEPRINT_TOOLS = ORCHESTRA_TOOLS;
export const ORCHESTRA_CLASSIC_TOOLS = ORCHESTRA_TOOLS.filter(
  (tool) => tool.name !== 'record_verdict'
);

export const ORCHESTRA_WORKER_BOARD_TOOLS = ORCHESTRA_TOOLS.filter(
  (tool) => tool.name === 'board_post' || tool.name === 'board_read'
);

export const ORCHESTRA_VERIFIER_TOOLS = ORCHESTRA_TOOLS.filter(
  (tool) => tool.name === 'board_post' || tool.name === 'board_read' || tool.name === 'record_verdict'
);

export type OrchestraToolName = (typeof ORCHESTRA_TOOLS)[number]['name'];
