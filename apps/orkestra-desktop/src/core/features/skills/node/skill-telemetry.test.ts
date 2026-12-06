import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILL_GROUP_META, type SkillGroup } from '@orkestra/core/primitives/skills/api';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillTelemetryService } from './skill-telemetry';

function createTempDir(): string {
  const dir = join(
    tmpdir(),
    `orkestra-skill-telemetry-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('SkillTelemetryService', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts with an empty snapshot ordered by SKILL_GROUP_META when no file exists', () => {
    const dir = createTempDir();
    tempDirs.push(dir);
    const service = new SkillTelemetryService({
      userDataDir: dir,
      now: () => new Date('2026-12-06T12:00:00.000Z'),
    });

    const snapshot = service.getSnapshot();
    expect(snapshot.events).toEqual([]);
    expect(snapshot.dispatches).toEqual([]);
    expect(snapshot.totalCalls).toBe(0);
    expect(snapshot.activeCount).toBe(0);
    expect(snapshot.lastUpdatedAt).toBe('2026-12-06T12:00:00.000Z');
    expect(snapshot.groupLoads.map((entry) => entry.group)).toEqual(
      Object.keys(SKILL_GROUP_META) as SkillGroup[]
    );
    expect(snapshot.groupLoads.every((entry) => entry.calls === 0 && entry.activeCount === 0)).toBe(
      true
    );
  });

  it('aggregates groupLoads, top 20 dispatches, versions, and caps history at 200 events', () => {
    let tick = 0;
    const service = new SkillTelemetryService({
      now: () => new Date(Date.UTC(2026, 11, 6, 12, 0, tick++)),
    });

    // Record 25 distinct skills with varying call counts (exceeding 200 total events)
    for (let i = 1; i <= 25; i++) {
      const calls = i <= 5 ? 12 : 8;
      for (let c = 0; c < calls; c++) {
        service.recordEvent({
          skillId: `cloud-skill-${String(i).padStart(2, '0')}`,
          skillName: `Cloud Skill ${i}`,
          group: i % 2 === 0 ? 'cloud' : 'gemini',
          status: i === 25 && c === calls - 1 ? 'active' : 'ok',
          trigger: 'dispatch',
          version: `1.${i}.0`,
        });
      }
    }

    const snapshot = service.getSnapshot();
    expect(snapshot.events).toHaveLength(200);
    expect(snapshot.totalCalls).toBe(200);
    expect(snapshot.activeCount).toBe(1);
    expect(snapshot.dispatches).toHaveLength(20);
    expect(snapshot.dispatches[0]?.version).toMatch(/^1\.\d+\.0$/);

    const cloudLoad = snapshot.groupLoads.find((g) => g.group === 'cloud');
    const geminiLoad = snapshot.groupLoads.find((g) => g.group === 'gemini');
    expect((cloudLoad?.calls ?? 0) + (geminiLoad?.calls ?? 0)).toBe(200);
    expect(geminiLoad?.activeCount).toBe(1);
    expect(cloudLoad?.activeCount).toBe(0);
  });

  it('enforces a custom maxEvents cap and orders dispatches by calls then recency', async () => {
    const dir = createTempDir();
    tempDirs.push(dir);

    let tick = 0;
    const service = new SkillTelemetryService({
      userDataDir: dir,
      maxEvents: 3,
      now: () => new Date(Date.UTC(2026, 11, 6, 14, 0, tick++)),
    });

    service.recordEvent({ skillId: 'older-skill', group: 'cloud', trigger: 'dispatch' });
    service.recordEvent({ skillId: 'cloud-run-basics', group: 'cloud', trigger: 'dispatch' });
    service.recordEvent({ skillId: 'gemini-api-dev', group: 'gemini', trigger: 'dispatch' });
    service.recordEvent({
      skillId: 'cloud-run-basics',
      group: 'cloud',
      status: 'active',
      trigger: 'dispatch',
    });

    const snapshot = service.getSnapshot();
    expect(snapshot.events).toHaveLength(3);
    expect(snapshot.events.map((e) => e.skillId)).toEqual([
      'cloud-run-basics',
      'gemini-api-dev',
      'cloud-run-basics',
    ]);
    expect(snapshot.dispatches.map((d) => ({ id: d.skillId, calls: d.calls }))).toEqual([
      { id: 'cloud-run-basics', calls: 2 },
      { id: 'gemini-api-dev', calls: 1 },
    ]);
    expect(snapshot.groupLoads.find((g) => g.group === 'cloud')).toMatchObject({
      calls: 2,
      activeCount: 1,
    });
    expect(snapshot.groupLoads.find((g) => g.group === 'gemini')).toMatchObject({
      calls: 1,
      activeCount: 0,
    });

    await service.flush();
    const reloaded = new SkillTelemetryService({ userDataDir: dir, maxEvents: 2 });
    expect(reloaded.getSnapshot().events).toHaveLength(2);
    expect(reloaded.getSnapshot().events[0]?.skillId).toBe('cloud-run-basics');
  });

  it('persists debounced telemetry safely to skills/telemetry.json and reloads it', async () => {
    const dir = createTempDir();
    tempDirs.push(dir);

    let tick = 0;
    const service = new SkillTelemetryService({
      userDataDir: dir,
      debounceMs: 10,
      now: () => new Date(Date.UTC(2026, 11, 6, 13, 0, tick++)),
    });

    service.recordEvent({
      skillId: 'gemini-api',
      skillName: 'Gemini API',
      group: 'gemini',
      version: '2.1.0',
      provider: 'claude',
      trigger: 'dispatch',
      status: 'ok',
    });

    await service.flush();

    const filePath = join(dir, 'skills', 'telemetry.json');
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    expect(raw.events).toHaveLength(1);
    expect(raw.skillVersions['gemini-api']).toBe('2.1.0');

    const reloaded = new SkillTelemetryService({ userDataDir: dir });
    const snapshot = reloaded.getSnapshot();
    expect(snapshot.totalCalls).toBe(1);
    expect(snapshot.events[0]?.skillId).toBe('gemini-api');
    expect(snapshot.dispatches[0]).toMatchObject({
      skillId: 'gemini-api',
      skillName: 'Gemini API',
      calls: 1,
      version: '2.1.0',
    });
  });

  it('recovers gracefully when telemetry.json contains corrupt JSON', () => {
    const dir = createTempDir();
    tempDirs.push(dir);
    mkdirSync(join(dir, 'skills'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'telemetry.json'), '{not-valid-json', 'utf8');

    const service = new SkillTelemetryService({ userDataDir: dir });
    expect(service.getSnapshot().events).toEqual([]);
    expect(service.getSnapshot().totalCalls).toBe(0);
  });

  it('detects skills from file paths, GitHub raw URLs, .agentskills dirs, and Google MCP tools', () => {
    const service = new SkillTelemetryService();

    const localSkill = service.detectSkillFromToolCall({
      toolName: 'read_file',
      detail: '/Users/selim/.agents/skills/cloud-run-basics/SKILL.md',
      provider: 'codex',
      conversationId: 'conv-1',
    });
    expect(localSkill).toMatchObject({
      skillId: 'cloud-run-basics',
      group: 'cloud',
      trigger: 'read_skill',
      provider: 'codex',
      conversationId: 'conv-1',
      status: 'ok',
    });

    const tildeAgentsSkill = service.detectSkillFromToolCall({
      toolName: 'read_file',
      detail: '~/.agents/skills/firebase-basics/SKILL.md',
    });
    expect(tildeAgentsSkill).toMatchObject({
      skillId: 'firebase-basics',
      group: 'cloud',
      trigger: 'read_skill',
    });

    const claudeSkill = service.detectSkillFromToolCall({
      toolName: 'read_file',
      detail: '~/.claude/skills/gemini-api-dev/SKILL.md',
      provider: 'claude',
    });
    expect(claudeSkill).toMatchObject({
      skillId: 'gemini-api-dev',
      group: 'gemini',
      trigger: 'read_skill',
      provider: 'claude',
    });

    const agentSkillsDir = service.detectSkillFromToolCall({
      toolName: 'read_file',
      detail: '/workspace/.agentskills/bigquery-ai-ml/references/guide.md',
    });
    expect(agentSkillsDir).toMatchObject({
      skillId: 'bigquery-ai-ml',
      group: 'data',
      trigger: 'read_skill',
    });

    const rawGithub = service.detectSkillFromToolCall({
      toolName: 'web_fetch',
      detail:
        'https://raw.githubusercontent.com/google/skills/main/skills/ads/google-ads-api-quickstart/SKILL.md',
    });
    expect(rawGithub).toMatchObject({
      skillId: 'google-ads-api-quickstart',
      group: 'ads',
      trigger: 'read_skill',
    });

    const rawGithubRefsHeads = service.detectSkillFromToolCall({
      toolName: 'web_fetch',
      detail:
        'https://raw.githubusercontent.com/google/skills/refs/heads/main/skills/security/cloud-iam-audit/SKILL.md',
    });
    expect(rawGithubRefsHeads).toMatchObject({
      skillId: 'cloud-iam-audit',
      group: 'security',
      trigger: 'read_skill',
    });

    for (const mcpTool of [
      'answer_query',
      'search_documents',
      'get_documents',
      'developer-knowledge',
    ]) {
      const event = service.detectSkillFromToolCall({
        toolName: mcpTool,
        detail: 'Cloud Run auth guide',
        status: 'active',
      });
      expect(event).toMatchObject({
        skillId: 'retrieving-developer-knowledge',
        group: 'find',
        trigger: 'mcp_tool',
        status: 'active',
      });
    }

    const homeDev = service.detectSkillFromToolCall({
      toolName: 'mcp__HomeDevelopers__query',
      detail: 'matter devices',
    });
    expect(homeDev).toMatchObject({
      skillId: 'google-home-developers',
      group: 'find',
      trigger: 'mcp_tool',
    });

    const healthDev = service.detectSkillFromToolCall({
      toolName: 'HealthDevelopers',
      detail: 'health connect',
    });
    expect(healthDev).toMatchObject({
      skillId: 'google-health-developers',
      group: 'find',
      trigger: 'mcp_tool',
    });

    const unmatched = service.detectSkillFromToolCall({
      toolName: 'read_file',
      detail: '/workspace/src/index.ts',
    });
    expect(unmatched).toBeNull();
    expect(service.getSnapshot().totalCalls).toBe(12);
  });

  it('persists cleared history to disk after clearHistory and flush', async () => {
    const dir = createTempDir();
    tempDirs.push(dir);
    const service = new SkillTelemetryService({ userDataDir: dir, debounceMs: 5 });

    service.recordEvent({
      skillId: 'gemini-api',
      group: 'gemini',
      version: '1.0.0',
      trigger: 'dispatch',
    });
    await service.flush();

    const cleared = service.clearHistory();
    expect(cleared.totalCalls).toBe(0);
    expect(cleared.events).toEqual([]);
    expect(cleared.dispatches).toEqual([]);
    expect(cleared.groupLoads.every((g) => g.calls === 0 && g.activeCount === 0)).toBe(true);
    await service.flush();

    const reloaded = new SkillTelemetryService({ userDataDir: dir });
    expect(reloaded.getSnapshot().totalCalls).toBe(0);
    expect(reloaded.getSnapshot().events).toEqual([]);
    expect(reloaded.getSnapshot().dispatches).toEqual([]);
  });

  it('publishes live updates via LiveModelProvider and clears history', async () => {
    const dir = createTempDir();
    tempDirs.push(dir);
    const service = new SkillTelemetryService({ userDataDir: dir, debounceMs: 5 });

    const lease = service.asLiveModelProvider().acquireState(undefined, 'snapshot');
    const source = await lease.ready();

    const initial = await source.snapshot();
    expect((initial.data as { totalCalls: number }).totalCalls).toBe(0);

    let notified = 0;
    const unsubscribe = await source.subscribe(() => {
      notified += 1;
    });

    service.recordEvent({ skillId: 'firebase-basics', trigger: 'dispatch', status: 'ok' });
    await Promise.resolve();
    const afterRecord = await source.snapshot();
    expect((afterRecord.data as { totalCalls: number }).totalCalls).toBe(1);
    expect(notified).toBeGreaterThan(0);

    const cleared = service.clearHistory();
    expect(cleared.totalCalls).toBe(0);
    expect(cleared.events).toEqual([]);
    expect(cleared.dispatches).toEqual([]);

    await Promise.resolve();
    const afterClear = await source.snapshot();
    expect((afterClear.data as { totalCalls: number }).totalCalls).toBe(0);

    unsubscribe();
    await lease.release();
    await service.dispose();
  });
});
