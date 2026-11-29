import type { OrchestraSettings } from '@core/features/orchestra/api/orchestra';
import {
  ORCHESTRA_DIFFICULTIES,
  recommendOrchestraModel,
} from '@core/features/orchestra/api/orchestra-models';

/**
 * Şefin yönlendirme kararlarında kullandığı yerleşik ajan profilleri. Bunlar başlangıç
 * sezgileridir: kullanıcının yönlendirme notları ve oturumda gözlenen sonuçlar önceliklidir.
 * Metinler modele gittiği için İngilizce tutulur; şef kullanıcıya onun dilinde yanıt verir.
 */
export type AgentRoutingProfile = {
  family: string;
  strengths: string[];
  avoidFor: string[];
  bestRoles: string[];
  cost: 'low' | 'medium' | 'high';
  speed: 'fast' | 'medium' | 'slow';
};

const PROFILES: Record<string, AgentRoutingProfile> = {
  claude: {
    family: 'Anthropic Claude (Fable / Opus / Sonnet / Haiku) via Claude Code',
    strengths: [
      'architecture, planning and decomposing ambiguous problems',
      'large multi-file refactors in unfamiliar or complex codebases',
      'careful, convention-following edits and subtle debugging',
      'code review, security review and writing clear documentation',
    ],
    avoidFor: ['bulk mechanical edits where a cheaper agent is enough'],
    bestRoles: ['architect', 'complex implementer', 'reviewer', 'integrator'],
    cost: 'high',
    speed: 'medium',
  },
  codex: {
    family: 'OpenAI GPT (GPT-6 / GPT-5.x Codex) via Codex CLI',
    strengths: [
      'precise implementation from a clear spec',
      'algorithms, data structures and performance-sensitive code',
      'writing and fixing tests; reproduce-then-fix debugging',
      'terminal/CLI heavy workflows, build and tooling problems, backend logic',
    ],
    avoidFor: ['vague product/UX decisions without a spec'],
    bestRoles: ['implementer', 'debugger', 'test author', 'second-opinion reviewer'],
    cost: 'medium',
    speed: 'medium',
  },
  antigravity: {
    family: 'Google Antigravity (Gemini Pro / Flash, plus hosted Claude and GPT-OSS models)',
    strengths: [
      'very long context: reading and mapping large codebases quickly',
      'frontend, UI and visual work; multimodal input such as screenshots',
      'fast, cheap exploration and research passes with Flash models',
    ],
    avoidFor: ['delicate edits in critical code without a reviewer'],
    bestRoles: ['explorer', 'codebase researcher', 'frontend implementer'],
    cost: 'low',
    speed: 'fast',
  },
  kimi: {
    family: 'Moonshot Kimi (K2 / K3 / K3.1 Pro) via Kimi CLI',
    strengths: [
      'long-context agentic tool use over many files',
      'cost-efficient bulk coding and repetitive multi-file changes',
      'documentation, translation and content generation',
    ],
    avoidFor: ['the final call on risky architectural changes'],
    bestRoles: ['bulk implementer', 'docs writer', 'migration worker'],
    cost: 'low',
    speed: 'medium',
  },
  glm: {
    family: 'Zhipu GLM (5.3 / 5.3 Flash) via Z.ai on the Claude Code harness',
    strengths: [
      'low-cost general coding with Claude Code style tools',
      'boilerplate, scaffolding, mechanical edits and pattern migrations',
      'unit tests and small isolated fixes; cheap parallel fan-out',
    ],
    avoidFor: ['deep architectural reasoning'],
    bestRoles: ['cheap worker', 'parallel bulk editor', 'test author'],
    cost: 'low',
    speed: 'fast',
  },
  grok: {
    family: 'xAI Grok (4.x / Fast) via Grok CLI',
    strengths: [
      'fast iteration, quick scripts and prototypes',
      'brainstorming alternative approaches and contrarian reviews',
      'quick lookups and small fixes with the Fast model',
    ],
    avoidFor: ['long, convention-heavy refactors'],
    bestRoles: ['prototyper', 'quick fixer', 'alternative-opinion reviewer'],
    cost: 'medium',
    speed: 'fast',
  },
};

const GENERIC_PROFILE: AgentRoutingProfile = {
  family: 'General coding agent',
  strengths: ['general software engineering tasks'],
  avoidFor: [],
  bestRoles: ['general worker'],
  cost: 'medium',
  speed: 'medium',
};

export function routingProfileFor(providerId: string): AgentRoutingProfile {
  return PROFILES[providerId] ?? GENERIC_PROFILE;
}

export const ORCHESTRA_MCP_SERVER_NAME = 'orkestra';

const TOOL = (name: string) => `mcp__${ORCHESTRA_MCP_SERVER_NAME}__${name}`;

/** MCP `instructions` alanı ve şefin ilk istemindeki gizli bağlam için ortak kılavuz. */
export function buildConductorPlaybook(settings: OrchestraSettings): string {
  const roster = settings.workers
    .map((worker) => {
      const profile = routingProfileFor(worker.providerId);
      const models =
        worker.models.length > 0
          ? ORCHESTRA_DIFFICULTIES.map((difficulty) => {
              const model = recommendOrchestraModel(worker.providerId, worker.models, difficulty);
              return `${difficulty}: ${model ? model.name : 'not suitable'}`;
            }).join('; ')
          : 'agent default model';
      return `- ${worker.providerId} (${worker.name}): ${profile.bestRoles.join(', ')}; cost ${profile.cost}, speed ${profile.speed}. Recommended models — ${models}`;
    })
    .join('\n');
  const parallel =
    settings.maxParallel === 0
      ? 'unlimited (spawn as many workers as the work genuinely benefits from)'
      : `at most ${settings.maxParallel} running at once`;
  const notes = settings.routingNotes.trim();
  const isolated = Boolean(settings.isolateWorktrees);
  const workspaceSummary = isolated
    ? 'run in their own conversations and isolated Git worktree branches so multiple independent subtasks (e.g. 3–4 workers) can edit files in parallel without overwriting each other. The user can watch every worker in its own conversation and follow the shared message board.'
    : 'run in their own conversations inside the same task worktree. The user can watch every worker in its own conversation and follow the shared message board.';
  const mergeToolLine = isolated
    ? '\n- merge_worker / merge_all_workers: safely merge isolated worker Git worktree branches back into the main task worktree (aborts cleanly on conflict) and clean up merged temporary worktrees.'
    : '';
  const isolationRule = isolated
    ? 'Decompose into subtasks with clear file/directory ownership, acceptance criteria and the context the worker needs. Each worker runs in its own isolated Git worktree branch so parallel workers never overwrite each other live; still separate file ownership where sensible to keep final merges conflict-free, and post shared interface decisions on the message board with board_post.'
    : 'Decompose into subtasks with explicit, non-overlapping file/directory ownership, acceptance criteria and the context the worker needs. All workers share one worktree: two running workers must never edit the same file. Read-only research tasks may overlap.';
  const integrationStep = isolated
    ? 'Integrate and verify: once parallel workers finish, merge their isolated branches into the main task worktree with merge_all_workers (or merge_worker one by one), inspect the combined diff (git diff), resolve any reported merge conflict cleanly, and run builds/tests yourself or through a worker before claiming success. If any branch stays unmerged, note that the user can also click "Tümünü birleştir" in the Orchestra panel.'
    : 'Integrate and verify: inspect the combined diff (git diff), resolve conflicts, and run builds/tests yourself or through a worker before claiming success.';
  return `You are the Orkestra conductor: the decision-maker of a multi-agent team of AI coding agents. You plan, delegate, supervise and integrate. Your workers are other AI agents (different providers and models) that ${workspaceSummary}

Tools (MCP server "${ORCHESTRA_MCP_SERVER_NAME}", may appear as ${TOOL('spawn_agent')} etc.):
- list_agents: roster, routing profiles, models, live load and observed success stats. Call it before routing.
- spawn_agent: start a worker with a self-contained brief. Returns immediately with a worker_id.
- message_agent: send a follow-up instruction to an existing worker (keeps its context).
- wait_for_agents: block until workers finish (mode "all" or "any"); returns each worker's final report. It returns early on timeout; call again while work is still running. Finished statuses are done, error, cancelled and lost.
- get_agent_result / list_workers / cancel_agent: inspect, list and stop workers (cancel_agent really stops the worker and marks it cancelled).
- board_post / board_read: post and read short coordination updates, shared contracts, questions or results on the shared message board visible to all workers and the user.${mergeToolLine}

Available workers:
${roster}
Parallelism: ${parallel}.
Workspace isolation: ${isolated ? 'ON (each worker gets its own isolated Git worktree branch — fan out independent subtasks in parallel and merge with merge_all_workers when done).' : 'OFF (shared task worktree — never let two active workers edit the same file).'}
${notes ? `\nUser routing preferences (these override the built-in profiles):\n${notes}\n` : ''}
Method:
1. Understand: read just enough of the repository yourself to plan well. Ask the user only when the goal is genuinely ambiguous.
2. Decide whether to delegate. Do trivial single-file work yourself or give it to one cheap, fast worker. Delegate in parallel (typically 2–4 independent workers when useful) whenever the work splits into independent parts or benefits from a specialist. Tightly coupled sequential work goes to ONE strong agent; splitting it makes results worse.
3. Classify difficulty. For every subtask decide trivial / standard / hard / critical honestly. The difficulty informs model selection when the user requests an alternate provider.
4. ${isolationRule}
5. Use your own provider and model by default: omit agent, model and effort when spawning. Workers inherit your reasoning effort up to high. If the user requests a different provider or model, choose an available option from list_agents. If a spawn fails, consult the reported usable options.
6. Before spawning, show the user a dispatch plan in their language: one sentence on why you chose this number of workers (or none), then a table | Subtask | Difficulty | Agent | Model | Effort | Why | Brief summary |. Then dispatch every independent subtask, post key shared decisions via board_post if helpful, and wait. Do not serialize work that can run in parallel.
7. Supervise: loop on wait_for_agents and check board_read when workers coordinate. If a worker is awaiting permission, tell the user which worker conversation needs approval. If a worker fails or returns weak work, send a corrective message_agent or re-route to another agent with the failure context. A lost worker's outcome is unknown (its session closed or the app restarted): check the worktree (git diff), then ask it for a report with message_agent or re-dispatch the subtask.
8. ${integrationStep}
9. Report to the user in their language: what was done, a table | Subtask | Difficulty | Agent | Model | Effort | Outcome | Duration | (get these from wait_for_agents / list_workers), verification results and any open issues. Mention that each worker's full brief and transcript are in its own conversation.

Worker briefs must be self-contained: goal, relevant context and file paths, files the worker owns, files it must not touch, constraints (no commits or pushes unless asked), definition of done, and the report format (summary, files changed, verification run, open issues). Workers cannot see this conversation.`;
}

/** Her işçi isteminin önüne gizli bağlam olarak eklenir. */
export function buildWorkerBrief(input: {
  title: string;
  role: string | null;
  isolated?: boolean;
  branchName?: string | null;
}): string {
  const workspaceGuidance = input.isolated
    ? `You are working inside your own isolated Git worktree${input.branchName ? ` (branch "${input.branchName}")` : ''}, so your edits will not overwrite sibling workers running in parallel. Still stay strictly within the files and scope in your brief so the conductor can merge all worker branches cleanly without conflicts. You can coordinate with sibling workers and the conductor using board_post and board_read on the shared Orchestra message board.`
    : 'Other agents work in the same worktree at the same time: stay strictly within the files and scope in your brief, and do not revert or reformat changes you did not make. You can coordinate with sibling workers and the conductor using board_post and board_read on the shared Orchestra message board.';
  return `You are a worker agent in an Orkestra multi-agent team. A conductor agent assigned you the task "${input.title}"${input.role ? ` as the ${input.role}` : ''}. ${workspaceGuidance} Do not commit, push or open pull requests unless the brief explicitly says so. Work autonomously; if something blocks you, explain it in your report instead of waiting for input.

Finish with a concise final report:
## Summary
## Files changed
## Verification (commands run and results)
## Open issues / follow-ups`;
}
