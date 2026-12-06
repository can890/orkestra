import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createScope } from '@orkestra/shared/concurrency';
import { noopLogger } from '@orkestra/shared/logger';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SKILL_AGENT_TARGETS, SKILL_AGENT_TARGETS } from '#primitives/skills/api';
import { createAgentConfigSkillsModel } from '#runtimes/agent-config/node/state/live-models';
import type { AgentPluginHost, PluginFs } from '#services/agent-plugins/api/plugins';
import type { PtySpawner } from '#services/pty/api';
import { AgentSkillsManager, computeSkillContentHash } from './skills';

class MemoryPluginFs implements PluginFs {
  readonly files = new Map<string, string>();

  async read(filePath: string): Promise<string | null> {
    return this.files.get(filePath) ?? null;
  }

  async write(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async delete(filePath: string): Promise<void> {
    const prefix = `${filePath}/`;
    for (const key of [...this.files.keys()]) {
      if (key === filePath || key.startsWith(prefix)) this.files.delete(key);
    }
  }

  async exists(filePath: string): Promise<boolean> {
    return this.files.has(filePath);
  }

  async list(dirPath: string): Promise<string[]> {
    const prefix = `${dirPath}/`;
    const entries = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const entry = key.slice(prefix.length).split('/')[0];
      if (entry) entries.add(entry);
    }
    return [...entries].sort();
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempProjectDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'orkestra-project-skills-'));
  tempDirs.push(dir);
  return dir;
}

function makeManager() {
  const fs = new MemoryPluginFs();
  const scope = createScope({ label: 'test-skills', logger: noopLogger });
  const model = createAgentConfigSkillsModel();
  const manager = new AgentSkillsManager(
    {
      scope,
      agentHost: { fs, homeDir: '/home/ada' } as unknown as AgentPluginHost,
      ptySpawner: {} as PtySpawner,
      logger: noopLogger,
    },
    model
  );
  return { fs, manager, model, scope };
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

describe('AgentSkillsManager', () => {
  it('scans all global agent directories and merges duplicate skill names with accurate agents', async () => {
    const { fs, manager } = makeManager();
    const skillMd = `---
name: "gemini-api"
description: "Work with Gemini API"
metadata:
  version: "2.1.0"
  publisher: "Google"
  category: "AI/ML"
---

# Gemini API
`;
    await fs.write('.agents/skills/gemini-api/SKILL.md', skillMd);
    await fs.write('.agents/skills/gemini-api/references/sdk.md', '# SDK');
    await fs.write('.claude/skills/gemini-api/SKILL.md', skillMd);
    await fs.write('.gemini/config/skills/gemini-api/SKILL.md', skillMd);
    await fs.write('.codex/skills/only-codex/SKILL.md', '---\nname: only-codex\ndescription: Codex skill\n---\n');
    await fs.write(
      '.agentskills/.orkestra/skillssh-installs.json',
      JSON.stringify({
        'only-codex': {
          sourceRef: 'acme/codex-skills',
          catalogSkillId: 'skillssh:acme/codex-skills/only-codex',
          skillShPath: 'skills/only-codex',
        },
      })
    );

    const installed = await manager.refresh();
    expect(installed).toHaveLength(2);

    const gemini = installed.find((s) => s.installId === 'gemini-api');
    expect(gemini).toMatchObject({
      id: 'gemini-api',
      installId: 'gemini-api',
      displayName: 'gemini-api',
      version: '2.1.0',
      installedVersion: '2.1.0',
      publisher: 'Google',
      category: 'AI/ML',
      group: 'gemini',
      scope: 'global',
      agents: ['universal', 'antigravity', 'claude'],
      companionFilePaths: ['references/sdk.md'],
    });
    expect(gemini?.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // Backward-compatible legacy skillssh provenance record
    const codexSkill = installed.find((s) => s.installId === 'only-codex');
    expect(codexSkill).toMatchObject({
      id: 'skillssh:acme/codex-skills/only-codex',
      installId: 'only-codex',
      source: 'skillssh',
      sourceRef: 'acme/codex-skills',
      skillShPath: 'skills/only-codex',
      agents: ['codex'],
    });
  });

  it('installs global multi-agent skills with companion files, SHA-256 hash, and provenance', async () => {
    const { fs, manager } = makeManager();
    const skillMd = `---
name: "cloud-run-basics"
description: "Deploy services on Cloud Run"
metadata:
  version: "1.2.0"
  publisher: "Google"
---

# Cloud Run
`;
    const files = [
      { path: 'references/deploy.md', content: 'gcloud run deploy' },
      { path: 'scripts/check.sh', content: '#!/bin/sh\necho ok\n' },
    ];

    const result = await manager.installSkill({
      id: 'cloud-run-basics',
      skillMdContent: skillMd,
      source: 'google',
      repo: 'googlecloudplatform/agent-skills',
      repoPath: 'skills/cloud/cloud-run-basics',
      category: 'Cloud',
      files,
      agents: ['universal', 'claude', 'gemini'],
    });

    expect(result.success).toBe(true);
    // Written to .agentskills (back-compat) and selected agent globalDirs
    expect(fs.files.get('.agentskills/cloud-run-basics/SKILL.md')).toBe(skillMd);
    expect(fs.files.get('.agents/skills/cloud-run-basics/SKILL.md')).toBe(skillMd);
    expect(fs.files.get('.agents/skills/cloud-run-basics/references/deploy.md')).toBe(
      'gcloud run deploy'
    );
    expect(fs.files.get('.claude/skills/cloud-run-basics/scripts/check.sh')).toBe(
      '#!/bin/sh\necho ok\n'
    );
    expect(fs.files.get('.gemini/skills/cloud-run-basics/SKILL.md')).toBe(skillMd);
    // Not written to unselected agent dirs
    expect(fs.files.has('.codex/skills/cloud-run-basics/SKILL.md')).toBe(false);
    expect(fs.files.has('.kimi/skills/cloud-run-basics/SKILL.md')).toBe(false);

    const expectedHash = computeSkillContentHash(skillMd, files);
    if (result.success) {
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({
        installId: 'cloud-run-basics',
        source: 'google',
        repo: 'googlecloudplatform/agent-skills',
        repoPath: 'skills/cloud/cloud-run-basics',
        group: 'cloud',
        version: '1.2.0',
        publisher: 'Google',
        agents: ['universal', 'claude', 'gemini'],
        companionFilePaths: ['references/deploy.md', 'scripts/check.sh'],
        contentHash: expectedHash,
      });
    }
  });

  it('rejects unsafe companion file paths during installation', async () => {
    const { fs, manager } = makeManager();

    const traversal = await manager.installSkill({
      id: 'safe-skill',
      skillMdContent: '---\nname: safe-skill\ndescription: test\n---\n',
      files: [{ path: '../escape.sh', content: 'boom' }],
    });
    expect(traversal.success).toBe(false);
    if (!traversal.success) {
      expect(traversal.error.type).toBe('invalid-state');
    }

    const overwriteSkillMd = await manager.installSkill({
      id: 'safe-skill',
      skillMdContent: '---\nname: safe-skill\ndescription: test\n---\n',
      files: [{ path: 'SKILL.md', content: 'overwrite' }],
    });
    expect(overwriteSkillMd.success).toBe(false);
    expect(fs.files.size).toBe(0);
  });

  it('installs, lists, syncs, and removes project-scoped skills safely', async () => {
    const projectDir = await makeTempProjectDir();
    const { manager } = makeManager();
    const skillMd = `---
name: "bigquery-ai-ml"
description: "Run BigQuery ML queries"
metadata:
  version: "1.0.0"
---

# BigQuery AI/ML
`;

    const installed = await manager.installSkill({
      id: 'bigquery-ai-ml',
      skillMdContent: skillMd,
      source: 'google',
      scope: 'project',
      projectPath: projectDir,
      agents: ['universal', 'claude'],
      files: [{ path: 'references/sql.md', content: 'SELECT 1;' }],
    });

    expect(installed.success).toBe(true);
    expect(await pathExists(path.join(projectDir, '.agents/skills/bigquery-ai-ml/SKILL.md'))).toBe(
      true
    );
    expect(
      await pathExists(path.join(projectDir, '.agents/skills/bigquery-ai-ml/references/sql.md'))
    ).toBe(true);
    expect(await pathExists(path.join(projectDir, '.claude/skills/bigquery-ai-ml/SKILL.md'))).toBe(
      true
    );
    expect(await pathExists(path.join(projectDir, '.gemini/skills/bigquery-ai-ml/SKILL.md'))).toBe(
      false
    );

    const metaRaw = await readFile(
      path.join(projectDir, '.agents/.orkestra-skills-meta.json'),
      'utf8'
    );
    expect(JSON.parse(metaRaw)['bigquery-ai-ml']).toMatchObject({
      source: 'google',
      group: 'data',
      agents: ['universal', 'claude'],
    });

    const listed = await manager.listProjectSkills(projectDir);
    expect(listed.success).toBe(true);
    if (listed.success) {
      expect(listed.data).toHaveLength(1);
      expect(listed.data[0]).toMatchObject({
        installId: 'bigquery-ai-ml',
        scope: 'project',
        projectPath: path.resolve(projectDir),
        group: 'data',
        agents: ['universal', 'claude'],
        companionFilePaths: ['references/sql.md'],
      });
    }

    // Sync project skill to gemini + antigravity only
    const synced = await manager.syncSkillAgents({
      name: 'bigquery-ai-ml',
      agents: ['antigravity', 'gemini'],
      scope: 'project',
      projectPath: projectDir,
    });
    expect(synced.success).toBe(true);
    expect(await pathExists(path.join(projectDir, '.agent/skills/bigquery-ai-ml/SKILL.md'))).toBe(
      true
    );
    expect(
      await pathExists(path.join(projectDir, '.gemini/skills/bigquery-ai-ml/references/sql.md'))
    ).toBe(true);
    expect(await pathExists(path.join(projectDir, '.claude/skills/bigquery-ai-ml/SKILL.md'))).toBe(
      false
    );
    expect(await pathExists(path.join(projectDir, '.agents/skills/bigquery-ai-ml/SKILL.md'))).toBe(
      false
    );

    // Partial removal: remove only antigravity
    const partialRemoved = await manager.removeSkill({
      name: 'bigquery-ai-ml',
      scope: 'project',
      projectPath: projectDir,
      agents: ['antigravity'],
    });
    expect(partialRemoved.success).toBe(true);
    if (partialRemoved.success) {
      expect(partialRemoved.data[0]?.agents).toEqual(['gemini']);
    }

    // Full removal
    const fullRemoved = await manager.removeSkill({
      name: 'bigquery-ai-ml',
      scope: 'project',
      projectPath: projectDir,
    });
    expect(fullRemoved.success).toBe(true);
    if (fullRemoved.success) {
      expect(fullRemoved.data).toEqual([]);
    }
  });

  it('syncs global skill agents while preserving companion files and cleans unselected dirs', async () => {
    const { fs, manager } = makeManager();

    await manager.installSkill({
      id: 'sync-me',
      skillMdContent: '---\nname: sync-me\ndescription: Sync test\n---\n',
      files: [{ path: 'docs/notes.md', content: 'hello' }],
      agents: ['universal', 'claude'],
    });

    const synced = await manager.syncSkillAgents({
      name: 'sync-me',
      agents: ['codex', 'kimi'],
    });

    expect(synced.success).toBe(true);
    expect(fs.files.has('.codex/skills/sync-me/SKILL.md')).toBe(true);
    expect(fs.files.get('.codex/skills/sync-me/docs/notes.md')).toBe('hello');
    expect(fs.files.has('.kimi/skills/sync-me/SKILL.md')).toBe(true);
    expect(fs.files.has('.claude/skills/sync-me/SKILL.md')).toBe(false);
    expect(fs.files.has('.agents/skills/sync-me/SKILL.md')).toBe(false);

    if (synced.success) {
      expect(synced.data[0]?.agents).toEqual(['codex', 'kimi']);
      expect(synced.data[0]?.companionFilePaths).toEqual(['docs/notes.md']);
    }
  });

  it('supports batch installation with partial failure reporting', async () => {
    const { manager } = makeManager();

    const batch = await manager.installSkillsBatch([
      {
        id: 'first-skill',
        skillMdContent: '---\nname: first-skill\ndescription: First\n---\n',
        agents: ['claude'],
      },
      {
        id: 'INVALID NAME',
        skillMdContent: '---\nname: bad\ndescription: Bad\n---\n',
      },
      {
        id: 'second-skill',
        skillMdContent: '---\nname: second-skill\ndescription: Second\n---\n',
        agents: ['gemini'],
      },
    ]);

    expect(batch.success).toBe(true);
    if (batch.success) {
      expect(batch.data.installedCount).toBe(2);
      expect(batch.data.failed).toHaveLength(1);
      expect(batch.data.failed[0]?.id).toBe('INVALID NAME');
      expect(batch.data.skills.map((s) => s.installId)).toEqual(['first-skill', 'second-skill']);
    }
  });

  it('creates and removes skills across all default agents and supports legacy string removal', async () => {
    const { fs, manager } = makeManager();

    const created = await manager.createSkill({
      name: 'my-helper',
      description: 'Helpful local skill',
      content: 'Use carefully.',
    });
    expect(created.success).toBe(true);
    if (created.success) {
      expect(created.data).toHaveLength(1);
      expect(created.data[0]?.agents).toEqual([...DEFAULT_SKILL_AGENT_TARGETS]);
    }
    for (const target of SKILL_AGENT_TARGETS) {
      for (const dir of target.globalDirs) {
        expect(fs.files.has(`${dir}/my-helper/SKILL.md`)).toBe(true);
      }
    }

    // Remove only from claude
    const partial = await manager.removeSkill({ name: 'my-helper', agents: ['claude'] });
    expect(partial.success).toBe(true);
    expect(fs.files.has('.claude/skills/my-helper/SKILL.md')).toBe(false);
    expect(fs.files.has('.codex/skills/my-helper/SKILL.md')).toBe(true);

    // Legacy string remove removes from every agent directory + .agentskills
    const removed = await manager.removeSkill('my-helper');
    expect(removed.success).toBe(true);
    if (removed.success) {
      expect(removed.data).toEqual([]);
    }
    for (const target of SKILL_AGENT_TARGETS) {
      for (const dir of target.globalDirs) {
        expect(fs.files.has(`${dir}/my-helper/SKILL.md`)).toBe(false);
      }
    }
    expect(fs.files.has('.agentskills/my-helper/SKILL.md')).toBe(false);
  });
});
