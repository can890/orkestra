import { describe, expect, it } from 'vitest';
import {
  analyzeBlueprintEconomics,
  createInitialTeamState,
  findOffLimitsMatches,
  findPathOwnershipOverlap,
  parseVerifierReport,
  resolveTeamBlueprintPreset,
  resolveTeamWorkerRole,
  sanitizeTeamBlueprint,
  type TeamCandidateAgent,
} from './orchestra-team-blueprint';
import { buildConductorPlaybook, buildWorkerBrief } from '../node/orchestra-playbook';
import type { OrchestraSettings } from './orchestra';

const INSTALLED_CANDIDATES: TeamCandidateAgent[] = [
  {
    providerId: 'antigravity',
    name: 'Antigravity',
    models: [
      { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
      { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
      { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
      { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
    ],
  },
  {
    providerId: 'claude',
    name: 'Claude Code',
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    ],
  },
  {
    providerId: 'codex',
    name: 'Codex',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
      { id: 'gpt-6-luna', name: 'GPT-6 Luna' },
    ],
  },
];

describe('orchestra-team-blueprint', () => {
  it('resolves Gemini 4 Trinity blueprint with Neon High lead, Hydrogen worker, Carbon verifier and Low scribe', () => {
    const bp = resolveTeamBlueprintPreset('gemini-4-trinity', INSTALLED_CANDIDATES);
    expect(bp.enabled).toBe(true);
    expect(bp.lead).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-neon-high',
      effort: 'high',
    });
    expect(bp.worker).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-hydrogen-high',
      effort: 'high',
    });
    expect(bp.verifier).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-carbon-high',
      effort: 'high',
    });
    expect(bp.scribe).toEqual({
      providerId: 'antigravity',
      modelId: 'gemini-4-hydrogen-low',
      effort: 'low',
    });
    expect(bp.leadNoCodeEdit).toBe(true);
    expect(bp.enforceProofGate).toBe(true);
    expect(bp.offLimitsWall).toBe(true);
    expect(bp.maxFixRounds).toBe(2);
  });

  it('seals all 8 quota leaks for the default blueprint and flags same-model verifier', () => {
    const bp = resolveTeamBlueprintPreset('gemini-4-trinity', INSTALLED_CANDIDATES);
    const econ = analyzeBlueprintEconomics(bp);
    expect(econ.sealedLeakCount).toBe(8);
    expect(econ.verifierIsIndependent).toBe(true);
    expect(econ.highCapActive).toBe(true);
    expect(econ.estimatedSavingsPct).toBeGreaterThanOrEqual(40);

    const biased = { ...bp, verifier: { ...bp.worker } };
    const biasedEcon = analyzeBlueprintEconomics(biased);
    expect(biasedEcon.verifierIsIndependent).toBe(false);
    expect(biasedEcon.sealedLeakCount).toBe(7);
  });

  it('preserves explicit XHigh/Max choices during sanitization and reflects quota economics accurately', () => {
    const bp = resolveTeamBlueprintPreset('gemini-4-trinity', INSTALLED_CANDIDATES);
    const sanitized = sanitizeTeamBlueprint(
      { ...bp, lead: { providerId: 'antigravity', modelId: 'gemini-4-neon-xhigh', effort: 'xhigh' } },
      INSTALLED_CANDIDATES
    );
    expect(sanitized.lead.modelId).toBe('gemini-4-neon-xhigh');
    expect(sanitized.lead.effort).toBe('xhigh');
    expect(analyzeBlueprintEconomics(sanitized).highCapActive).toBe(false);
  });

  it('blocks off-limits paths while allowing normal source files', () => {
    const blocked = findOffLimitsMatches([
      '.env',
      'apps/web/.env.production',
      'secrets/token.json',
      'db/migrations/2026_init.sql',
      'src/api/auth.ts',
      'src/ui/login.tsx',
    ]);
    expect(blocked).toEqual([
      '.env',
      'apps/web/.env.production',
      'secrets/token.json',
      'db/migrations/2026_init.sql',
    ]);
  });

  it('detects overlapping owned paths and permits disjoint parallel lanes', () => {
    expect(findPathOwnershipOverlap(['src/api/**'], ['src/ui/**', 'tests/**'])).toBeNull();
    expect(findPathOwnershipOverlap(['src/api/**'], ['src/api/users.ts'])).not.toBeNull();
    expect(findPathOwnershipOverlap(['src/**'], ['src/ui/**'])).not.toBeNull();
  });

  it('resolves worker roles and parses verifier ACCEPT/REJECT reports', () => {
    expect(resolveTeamWorkerRole('verifier', null)).toBe('verifier');
    expect(resolveTeamWorkerRole(undefined, 'Read-Only Reviewer')).toBe('verifier');
    expect(resolveTeamWorkerRole(undefined, 'Yazman')).toBe('scribe');
    expect(resolveTeamWorkerRole(undefined, 'frontend implementer')).toBe('worker');

    expect(parseVerifierReport('VERDICT: ACCEPT\nAll 42/42 tests pass.')).toEqual({
      verdict: 'accepted',
      proofSummary: '42/42 tests pass',
    });
    expect(parseVerifierReport('VERDICT: REJECT\nFailing test in auth.ts')).toEqual({
      verdict: 'rejected',
      proofSummary: null,
    });
  });

  it('generates locked-prefix blueprint playbook and role-specific worker briefs', () => {
    const bp = resolveTeamBlueprintPreset('gemini-4-trinity', INSTALLED_CANDIDATES);
    const settings: OrchestraSettings = {
      conductorProviderId: bp.lead.providerId,
      conductorModel: bp.lead.modelId,
      workers: INSTALLED_CANDIDATES,
      maxParallel: 3,
      autoApproveWorkers: true,
      isolateWorktrees: true,
      routingNotes: '',
      teamBlueprint: bp,
    };
    const playbook = buildConductorPlaybook(settings);
    expect(playbook.startsWith('[LOCKED BLUEPRINT PREFIX')).toBe(true);
    expect(playbook).toContain('NO CODE EDIT');
    expect(playbook).toContain('OFF-LIMITS WALL');
    expect(playbook).toContain('no_done_while_red');
    expect(playbook).toContain('record_verdict');
    expect(createInitialTeamState(bp).stage).toBe('planning');

    const verifierBrief = buildWorkerBrief({
      title: 'Diff doğrulama',
      role: 'verifier',
      teamRole: 'verifier',
      readOnly: true,
      proofCommands: ['pnpm test'],
    });
    expect(verifierBrief).toContain('STRICT READ-ONLY');
    expect(verifierBrief).toContain('VERDICT: ACCEPT');

    const scribeBrief = buildWorkerBrief({
      title: 'Ders kaydı',
      role: 'scribe',
      teamRole: 'scribe',
    });
    expect(scribeBrief).toContain('team/lessons.md');
    expect(scribeBrief).toContain('HANDOFF.md');
  });
});
