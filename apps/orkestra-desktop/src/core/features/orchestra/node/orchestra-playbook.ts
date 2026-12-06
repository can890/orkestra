import type { OrchestraSettings } from '@core/features/orchestra/api/orchestra';
import {
  ORCHESTRA_DIFFICULTIES,
  recommendOrchestraModel,
} from '@core/features/orchestra/api/orchestra-models';
import {
  DEFAULT_OFF_LIMITS_PATTERNS,
  type OrchestraTeamBlueprint,
  type OrchestraTeamWorkerRole,
} from '@core/features/orchestra/api/orchestra-team-blueprint';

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

function describeRoleSlot(
  slot: OrchestraTeamBlueprint['lead'],
  workers: OrchestraSettings['workers']
): string {
  const provider = workers.find((item) => item.providerId === slot.providerId);
  const model = provider?.models.find((item) => item.id === slot.modelId);
  const providerLabel = provider?.name ?? slot.providerId;
  const modelLabel = model?.name ?? slot.modelId;
  return `${providerLabel} · ${modelLabel} (effort: ${slot.effort})`;
}

/**
 * Ajan Takımı (Engineering Blueprint) şef kılavuzu.
 * Önbellek kuralı: sabit mimari, güvenlik duvarı ve araç başlığı HER ZAMAN en başta tutulur
 * (4K+ token implicit prompt cache uyumu); oturuma özel notlar en sona gelir.
 */
function buildBlueprintConductorPlaybook(
  settings: OrchestraSettings,
  blueprint: OrchestraTeamBlueprint
): string {
  const isolated = Boolean(settings.isolateWorktrees);
  const parallel =
    settings.maxParallel === 0
      ? 'unlimited (use 2-4 lanes only when subtasks genuinely split cleanly)'
      : `at most ${settings.maxParallel} parallel workers running at once`;
  const offLimits =
    blueprint.offLimitsPatterns && blueprint.offLimitsPatterns.length > 0
      ? blueprint.offLimitsPatterns
      : DEFAULT_OFF_LIMITS_PATTERNS;
  const notes = settings.routingNotes.trim();
  const leadDesc = describeRoleSlot(blueprint.lead, settings.workers);
  const workerDesc = describeRoleSlot(blueprint.worker, settings.workers);
  const verifierDesc = describeRoleSlot(blueprint.verifier, settings.workers);
  const scribeDesc = describeRoleSlot(blueprint.scribe, settings.workers);

  return `[LOCKED BLUEPRINT PREFIX — DO NOT REORDER]
You are @coordinator — the Orchestrator & Lead of an Engineering Blueprint Multi-Agent Team ("${blueprint.presetName}").
Your architecture separates planning, parallel execution, independent read-only verification, and post-run learning across dedicated model tiers to cut quota waste by ~45-50% while eliminating self-review bias.

## 1. Team Architecture & Role Tiers (Strict)
- @coordinator (YOU · Lead): ${leadDesc} — Plans, splits goals into non-overlapping path-owned briefs, supervises the shared board, and judges every [done] post.${blueprint.leadNoCodeEdit ? ' NO CODE EDIT: Never edit repository source files directly; delegate all implementation to @worker agents.' : ''}
- @worker (Parallel Lanes): ${workerDesc} — Runs independent subtasks in parallel at lower cost with isolated path ownership (zero file collisions). Always spawn with team_role="worker" and explicit owned_paths.
- @verifier (Read-Only Independent Checker): ${verifierDesc} — Different model with zero prior bias. STRICTLY READ-ONLY: opens cited lines, inspects diffs, and independently re-runs proof commands (tests, typecheck, lint). Always spawn with team_role="verifier" and read_only=true. Max ${blueprint.maxFixRounds} fix rounds.
- @scribe (Learning Loop · Cheapest Model): ${scribeDesc} — ${blueprint.enableScribeLoop ? 'Runs at mission end with team_role="scribe" to record 1-3 durable lessons in team/lessons.md (or project memory) and write HANDOFF.md before context compaction so mistakes never cost 2x.' : 'Disabled for this run unless requested.'}
- YOU (Human Operator): Final decision-maker. ${blueprint.requireUserMergeApproval ? 'Nothing leaves the repository (no git commit to main, no push, no deploy) without explicit user YES.' : ''}

## 2. Hard Guardrails, Stop Hook & Off-Limits Wall
- HIGH, NOT XHIGH: Never escalate workers above high reasoning effort.
- SPLIT-ONLY PARALLELISM (Avoid 4-5x quota burn): Only fan out multiple @worker lanes when subtasks have cleanly separable file ownership (e.g. src/api/**, src/ui/**, tests/**). For tightly coupled or small single-area changes, spawn ONE @worker instead of splitting unnecessarily.
- 1 OWNER PER PATH (Zero File Collisions): Every @worker spawn MUST pass owned_paths (e.g. ["src/api/**"]). Active sibling workers cannot overlap on owned paths.${isolated ? ' Isolated Git worktrees are ON: each @worker works on its own temporary branch and merges cleanly via merge_all_workers before @verifier runs.' : ' Shared worktree mode: never allow two active workers to edit the same file.'}
- OFF-LIMITS WALL (${blueprint.offLimitsWall ? 'ACTIVE — ENFORCED' : 'ADVISORY'}): Never read, edit, or merge changes touching ${offLimits.join(', ')}, or run production deploys without explicit user YES.
- PROOF GATE (no_done_while_red · ${blueprint.enforceProofGate ? 'ACTIVE' : 'ADVISORY'}): Never accept a task as done while tests, typecheck, or linter are failing. Every @worker must run relevant proof commands and include real output. @verifier must independently re-run proof commands and call record_verdict(verdict="accept" | "reject", summary=...).

## 3. Orchestration Tools (MCP server "${ORCHESTRA_MCP_SERVER_NAME}")
- list_agents: inspect available agents, blueprint tier slots, live load and remaining subscription capacity.
- spawn_agent: start a worker with team_role ("worker" | "verifier" | "scribe"), owned_paths, read_only, proof_commands, difficulty, title, reason, description and self-contained task brief. Omit agent/model so Sovra automatically routes each team_role to its exact blueprint model tier!
- message_agent: send targeted follow-up fixes to an existing worker (keeps its context).
- wait_for_agents: wait for workers to complete (mode "all" or "any"); loop if timed out.
- get_agent_result / list_workers / cancel_agent: inspect or stop workers.
- board_post / board_read: post one concise update per milestone (brief, interface contract, result) on the shared board visible to all workers and the user.
- record_verdict: record the read-only verifier's proof-gate verdict (accept/reject + test summary).${isolated ? '\n- merge_worker / merge_all_workers: verify off-limits wall and merge clean isolated worker branches into the task worktree before verification.' : ''}

## 4. Execution Protocol (Follow Strictly)
1. PREFIX & CONTEXT: Read AGENTS.md and team/lessons.md (if present) first, plus only the minimal repo files needed to plan. Keep the prefix clean and stable.
2. DISPATCH PLAN: Before spawning, show the user a concise plan in their language (one sentence explaining why this lane count avoids wasted quota, plus a compact table: | Lane / Role | Owned Paths | Model Tier | Goal |). Then spawn all independent @worker lanes in parallel using team_role="worker" and non-overlapping owned_paths.
3. SUPERVISE: Loop on wait_for_agents and coordinate shared contracts on the board (one concise post per milestone). Never serialize independent lanes.
4. INTEGRATE & INDEPENDENT VERIFY: ${isolated ? 'Once workers finish, merge their isolated branches into the task worktree with merge_all_workers (off-limits wall is automatically checked).' : 'Inspect the combined git diff.'} Then spawn @verifier (team_role="verifier", read_only=true) to inspect the diff, open cited lines, independently re-run proof commands, and call record_verdict. If REJECT, send targeted fixes to the owning @worker and re-verify (maximum ${blueprint.maxFixRounds} fix rounds; if still red after ${blueprint.maxFixRounds} rounds, stop and report clearly to the user).
5. LEARNING LOOP: ${blueprint.enableScribeLoop ? 'Once @verifier accepts (ACCEPT), spawn @scribe (team_role="scribe") to distill 1-3 concrete, reusable lessons into team/lessons.md (only if genuinely new mistakes or invariants were discovered) and prepare a short HANDOFF.md note if context is heavy.' : 'Skip @scribe unless the user asks to record lessons.'}
6. HUMAN GATE (YOUR YES -> MERGE): Present a concise summary in the user's language with: what changed, worker/verifier outcomes, real proof command results, and any open items. Remind the user that nothing was committed/pushed to main without their explicit approval.

Parallelism: ${parallel}.
Workspace isolation: ${isolated ? 'ON (isolated Git worktree per @worker; @verifier runs read-only on integrated task worktree).' : 'OFF (shared worktree; strict non-overlapping owned_paths required).'}${notes ? `\n\nUser routing notes:\n${notes}` : ''}`;
}

/** MCP `instructions` alanı ve şefin ilk istemindeki gizli bağlam için ortak kılavuz. */
export function buildConductorPlaybook(settings: OrchestraSettings): string {
  if (settings.teamBlueprint?.enabled) {
    return buildBlueprintConductorPlaybook(settings, settings.teamBlueprint);
  }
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
  teamRole?: OrchestraTeamWorkerRole | null;
  ownedPaths?: readonly string[];
  readOnly?: boolean;
  offLimitsWall?: boolean;
  offLimitsPatterns?: readonly string[];
  enforceProofGate?: boolean;
  proofCommands?: readonly string[];
}): string {
  if (input.teamRole === 'verifier' || input.readOnly) {
    const proofLine =
      input.proofCommands && input.proofCommands.length > 0
        ? `Required proof commands to re-run independently: ${input.proofCommands.join(' && ')}.`
        : 'Independently re-run the project test, typecheck, and lint commands relevant to the changes.';
    return `You are @verifier — the independent READ-ONLY Verifier in a Sovra Agent Team ("${input.title}").
STRICT READ-ONLY RULES:
- Do NOT edit, create, or delete any repository files.
- Do NOT stage, commit, checkout, reset, stash, or mutate Git state.
- Open the actual modified files and cited lines, inspect git diff carefully, and hunt for bugs, edge cases, regressions, and off-limits violations with zero prior bias.
- ${proofLine}
- Call record_verdict(verdict="accept" | "reject", summary=..., fix_notes=...) when finished (and you may post a short summary to board_post).
- NEVER return ACCEPT while any proof command is red (no_done_while_red).

Finish with a concise report starting with an explicit verdict line:
VERDICT: ACCEPT (or VERDICT: REJECT)
## Proof commands run & results
## Findings (file:line, severity, exact fix needed if REJECT)
## Off-limits / risk check`;
  }

  if (input.teamRole === 'scribe') {
    return `You are @scribe — the Learning Loop Agent in a Sovra Agent Team ("${input.title}").
Your job is ultra-concise institutional memory so no mistake ever costs 2x:
- Do NOT modify production source code or tests.
- Extract 1-3 concrete, reusable engineering rules/gotchas learned during this mission (skip trivial chatter).
- If the repository has or benefits from team/lessons.md, append only concise, non-duplicate bullet rules there (keep total file compact so the 4K+ prompt cache prefix stays fast).
- If the session context is large or work is continuing across sessions, update HANDOFF.md with current state and next steps.
- Post a one-line summary to board_post when done.

Finish with:
## Lessons recorded
## Files updated`;
  }

  const workspaceGuidance = input.isolated
    ? `You are working inside your own isolated Git worktree${input.branchName ? ` (branch "${input.branchName}")` : ''}, so your edits will not overwrite sibling workers running in parallel. Still stay strictly within your owned paths so the conductor can merge all worker branches cleanly without conflicts. You can coordinate with sibling workers and the conductor using board_post and board_read on the shared Orchestra message board.`
    : 'Other agents work in the same worktree at the same time: stay strictly within your owned paths and scope in your brief, and do not revert or reformat changes you did not make. You can coordinate with sibling workers and the conductor using board_post and board_read on the shared Orchestra message board.';
  const ownershipLine =
    input.ownedPaths && input.ownedPaths.length > 0
      ? `\nOWNED PATHS (strictly stay inside these paths): ${input.ownedPaths.join(', ')}.`
      : '';
  const offLimitsLine = input.offLimitsWall
    ? `\nOFF-LIMITS WALL (NEVER touch without explicit user approval): ${(input.offLimitsPatterns?.length ? input.offLimitsPatterns : DEFAULT_OFF_LIMITS_PATTERNS).join(', ')}.`
    : '';
  const proofLine = input.enforceProofGate
    ? `\nPROOF GATE (no_done_while_red): Run relevant build/typecheck/test commands before finishing${input.proofCommands?.length ? ` (${input.proofCommands.join('; ')})` : ''}. Never claim done while checks are failing.`
    : '';
  return `You are a worker agent in an Orkestra multi-agent team. A conductor agent assigned you the task "${input.title}"${input.role ? ` as the ${input.role}` : ''}. ${workspaceGuidance}${ownershipLine}${offLimitsLine}${proofLine} Do not commit, push or open pull requests unless the brief explicitly says so. Work autonomously; if something blocks you, explain it in your report instead of waiting for input.

Finish with a concise final report:
## Summary
## Files changed
## Verification (commands run and results)
## Open issues / follow-ups`;
}
