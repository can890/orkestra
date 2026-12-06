import type { CatalogSkill } from '@orkestra/core/primitives/skills/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearRepoTreeCache,
  computeContentHash,
  fetchGoogleSkillsCatalog,
  fetchRepoCompanionFiles,
  GOOGLE_SKILLS_INDEX_URL,
  GOOGLE_SKILLS_README_URL,
  loadBundledGoogleSkills,
  parseGoogleReadmeSkills,
} from './google-skills-source';
import {
  checkSkillUpdates,
  inspectSkillPackage,
  parsePackageSource,
  resolvePackageSkills,
  searchGoogleSkills,
} from './skills-package-service';

describe('google-skills-source', () => {
  beforeEach(() => {
    clearRepoTreeCache();
  });

  it('loads all 226 bundled Google skills with Featured 20 ranked first', () => {
    const skills = loadBundledGoogleSkills();

    expect(skills).toHaveLength(226);
    expect(skills.every((skill) => skill.source === 'google')).toBe(true);
    expect(skills.every((skill) => skill.repo === 'google/skills')).toBe(true);
    expect(skills.every((skill) => skill.brandColor === '#4285F4')).toBe(true);
    expect(skills.every((skill) => skill.publisher === 'google')).toBe(true);
    expect(skills.every((skill) => Boolean(skill.group))).toBe(true);
    expect(skills.every((skill) => skill.installed === false)).toBe(true);

    const featured = skills.filter((skill) => skill.featured);
    expect(featured).toHaveLength(20);
    expect(skills.slice(0, 20).map((skill) => skill.featuredRank)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1)
    );
    expect(skills[0].id).toBe('finding-google-skills');
  });

  it('parses README BEGIN/END SKILLS categories and display names', () => {
    const readme = `# Google Skills

Intro text with [ignored link](skills/ignored/nope)

<!-- BEGIN SKILLS -->
### AI/ML
- [Gemini API](skills/gemini/gemini-api) — Official Gemini SDK guide
- [**Genkit JS**](skills/genkit/developing-genkit-js/SKILL.md)

### Security
| Skill | Description |
| --- | --- |
| [Sign in with Google Web](skills/identity/sign-in-with-google-web) | Web auth |
<!-- END SKILLS -->

### Footer
- [After End](skills/cloud/after-end)
`;

    const parsed = parseGoogleReadmeSkills(readme);
    expect(parsed.get('gemini-api')).toEqual({
      displayName: 'Gemini API',
      category: 'AI/ML',
    });
    expect(parsed.get('developing-genkit-js')).toEqual({
      displayName: 'Genkit JS',
      category: 'AI/ML',
    });
    expect(parsed.get('sign-in-with-google-web')).toEqual({
      displayName: 'Sign in with Google Web',
      category: 'Security',
    });
    expect(parsed.has('ignored')).toBe(false);
    expect(parsed.has('after-end')).toBe(false);
  });

  it('fetches Google skills catalog from index.json and README.md', async () => {
    const fetchText = vi.fn(async (url: string) => {
      if (url === GOOGLE_SKILLS_INDEX_URL) {
        return JSON.stringify({
          skills: [
            {
              name: 'cloud-run-basics',
              description: 'Deploy containerized services on Cloud Run.',
              path: 'skills/cloud/cloud-run-basics',
            },
            {
              name: 'finding-google-skills',
              description: 'Discover official Google developer skills.',
              entrypoint:
                'https://raw.githubusercontent.com/google/skills/main/skills/general/finding-google-skills/SKILL.md',
            },
          ],
        });
      }
      if (url === GOOGLE_SKILLS_README_URL) {
        return `<!-- BEGIN SKILLS -->
### Infrastructure
- [Cloud Run Basics](skills/cloud/cloud-run-basics)
### Discovery
- [Finding Google Skills](skills/general/finding-google-skills)
<!-- END SKILLS -->`;
      }
      throw new Error(`Unexpected URL ${url}`);
    });

    const skills = await fetchGoogleSkillsCatalog(fetchText);

    expect(skills).toHaveLength(2);
    expect(skills[0]).toMatchObject({
      id: 'finding-google-skills',
      displayName: 'Finding Google Skills',
      category: 'Discovery',
      group: 'find',
      featured: true,
      featuredRank: 1,
      source: 'google',
      repo: 'google/skills',
      brandColor: '#4285F4',
      publisher: 'google',
    });
    expect(skills[1]).toMatchObject({
      id: 'cloud-run-basics',
      displayName: 'Cloud Run Basics',
      category: 'Infrastructure',
      group: 'cloud',
      featured: true,
      featuredRank: 11,
      entrypoint:
        'https://raw.githubusercontent.com/google/skills/main/skills/cloud/cloud-run-basics/SKILL.md',
    });
  });

  it('caches GitHub tree API, filters unsafe/oversized/binary companion files, and degrades silently on failure', async () => {
    const treeEntries = [
      { path: 'skills/gemini/gemini-api/SKILL.md', type: 'blob', size: 100 },
      { path: 'skills/gemini/gemini-api/references/models.md', type: 'blob', size: 100 },
      { path: 'skills/gemini/gemini-api/scripts/check.sh', type: 'blob', size: 80 },
      { path: 'skills/gemini/gemini-api/assets/logo.png', type: 'blob', size: 500 },
      { path: 'skills/gemini/gemini-api/references/huge.md', type: 'blob', size: 300 * 1024 },
      { path: 'skills/gemini/gemini-api/.git/config', type: 'blob', size: 50 },
      { path: 'skills/other/unrelated.md', type: 'blob', size: 50 },
    ];

    const fetchText = vi.fn(async (url: string) => {
      if (url.includes('/git/trees/main?recursive=1')) {
        return JSON.stringify({ tree: treeEntries });
      }
      if (url.endsWith('/references/models.md')) return '# Models';
      if (url.endsWith('/scripts/check.sh')) return '#!/bin/sh\necho ok';
      throw new Error(`Unexpected URL ${url}`);
    });

    const first = await fetchRepoCompanionFiles(
      'google/skills',
      'main',
      'skills/gemini/gemini-api',
      fetchText
    );
    expect(first).toEqual([
      { path: 'references/models.md', content: '# Models' },
      { path: 'scripts/check.sh', content: '#!/bin/sh\necho ok' },
    ]);

    // Second call reuses the 10-minute cached tree (no second tree API call)
    await fetchRepoCompanionFiles('google/skills', 'main', 'skills/gemini/gemini-api', fetchText);
    const treeCalls = fetchText.mock.calls.filter(([url]) =>
      url.includes('/git/trees/main?recursive=1')
    );
    expect(treeCalls).toHaveLength(1);

    // Rate limit / failure returns [] silently
    clearRepoTreeCache();
    const failingFetch = vi.fn(async () => {
      throw new Error('HTTP 403 rate limit exceeded');
    });
    const empty = await fetchRepoCompanionFiles(
      'google/skills',
      'main',
      'skills/gemini/gemini-api',
      failingFetch
    );
    expect(empty).toEqual([]);
  });

  it('computes deterministic SHA-256 content hashes independent of companion file order', () => {
    const hashA = computeContentHash('# Skill', [
      { path: 'scripts/run.sh', content: 'echo 1' },
      { path: 'references/a.md', content: 'doc' },
    ]);
    const hashB = computeContentHash('# Skill', [
      { path: 'references/a.md', content: 'doc' },
      { path: 'scripts/run.sh', content: 'echo 1' },
    ]);
    const hashChanged = computeContentHash('# Skill', [
      { path: 'references/a.md', content: 'doc updated' },
      { path: 'scripts/run.sh', content: 'echo 1' },
    ]);

    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashChanged);
  });
});

describe('skills-package-service', () => {
  beforeEach(() => {
    clearRepoTreeCache();
  });

  it('parses shorthand and GitHub URL package sources', () => {
    expect(parsePackageSource('google/skills')).toMatchObject({
      repo: 'google/skills',
      branch: 'main',
    });
    expect(parsePackageSource('android/skills')).toMatchObject({
      repo: 'android/skills',
      branch: 'main',
    });
    expect(parsePackageSource('flutter/skills')).toMatchObject({
      repo: 'flutter/skills',
      branch: 'main',
    });
    expect(parsePackageSource('https://github.com/firebase/agent-skills')).toMatchObject({
      repo: 'firebase/agent-skills',
      branch: 'main',
    });
    expect(
      parsePackageSource(
        'https://github.com/firebase/agent-skills/tree/canary/skills/firebase-firestore'
      )
    ).toMatchObject({
      repo: 'firebase/agent-skills',
      branch: 'canary',
      subpath: 'skills/firebase-firestore',
    });
    expect(() => parsePackageSource('not-a-repo')).toThrow();
    expect(() => parsePackageSource('https://gitlab.com/owner/repo')).toThrow();
  });

  it('inspects a repo without index.json via recursive tree and detects plugin marketplace', async () => {
    const composeSkillMd = `---
name: android-compose-ui
description: Build Jetpack Compose layouts
metadata:
  version: "1.2.0"
  publisher: android
---
# Compose
`;
    const fetchText = vi.fn(async (url: string) => {
      if (url.endsWith('/index.json')) {
        throw Object.assign(new Error('HTTP 404'), { statusCode: 404 });
      }
      if (url.includes('/git/trees/main?recursive=1')) {
        return JSON.stringify({
          tree: [
            { path: '.claude-plugin/marketplace.json', type: 'blob', size: 200 },
            { path: 'skills/android-compose-ui/SKILL.md', type: 'blob', size: 150 },
            { path: 'skills/android-compose-ui/references/state.md', type: 'blob', size: 90 },
          ],
        });
      }
      if (url.endsWith('/skills/android-compose-ui/SKILL.md')) return composeSkillMd;
      if (url.endsWith('/skills/android-compose-ui/references/state.md')) return '# State';
      throw new Error(`Unexpected URL ${url}`);
    });

    const inspected = await inspectSkillPackage('android/skills', fetchText);
    expect(inspected).toMatchObject({
      repo: 'android/skills',
      branch: 'main',
      hasIndexJson: false,
      hasPluginMarketplace: true,
    });
    expect(inspected.skills).toHaveLength(1);
    expect(inspected.skills[0]).toMatchObject({
      id: 'android-compose-ui',
      source: 'google',
      version: '1.2.0',
      publisher: 'android',
      repoPath: 'skills/android-compose-ui',
    });

    const payloads = await resolvePackageSkills(
      'android/skills',
      ['android-compose-ui'],
      fetchText
    );
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      id: 'android-compose-ui',
      version: '1.2.0',
      publisher: 'android',
      files: [{ path: 'references/state.md', content: '# State' }],
    });
    expect(payloads[0].contentHash).toBe(
      computeContentHash(composeSkillMd, [{ path: 'references/state.md', content: '# State' }])
    );
  });

  it('checks skill updates across up-to-date, update-available, removed-upstream, and unknown states', async () => {
    const sameMd = `---
name: same-skill
description: Same
metadata:
  version: "1.0.0"
---
Same body
`;
    const updatedMd = `---
name: outdated-skill
description: Updated
metadata:
  version: "1.1.0"
---
New body
`;

    const fetchText = vi.fn(async (url: string) => {
      if (url.includes('/same-skill/SKILL.md')) return sameMd;
      if (url.includes('/outdated-skill/SKILL.md')) return updatedMd;
      if (url.includes('/removed-skill/SKILL.md')) {
        throw Object.assign(new Error('HTTP 404'), { statusCode: 404 });
      }
      throw new Error('ECONNRESET');
    });

    const installed: CatalogSkill[] = [
      {
        id: 'same-skill',
        installId: 'same-skill',
        displayName: 'Same Skill',
        description: 'Same',
        source: 'google',
        repo: 'google/skills',
        repoPath: 'skills/cloud/same-skill',
        entrypoint:
          'https://raw.githubusercontent.com/google/skills/main/skills/cloud/same-skill/SKILL.md',
        installedVersion: '1.0.0',
        contentHash: computeContentHash(sameMd),
        frontmatter: { name: 'same-skill', description: 'Same' },
        installed: true,
      },
      {
        id: 'outdated-skill',
        installId: 'outdated-skill',
        displayName: 'Outdated Skill',
        description: 'Old',
        source: 'google',
        repo: 'google/skills',
        repoPath: 'skills/cloud/outdated-skill',
        entrypoint:
          'https://raw.githubusercontent.com/google/skills/main/skills/cloud/outdated-skill/SKILL.md',
        installedVersion: '1.0.0',
        contentHash: computeContentHash('old'),
        frontmatter: { name: 'outdated-skill', description: 'Old' },
        installed: true,
      },
      {
        id: 'removed-skill',
        installId: 'removed-skill',
        displayName: 'Removed Skill',
        description: 'Gone',
        source: 'openai',
        sourceUrl: 'https://github.com/openai/skills/tree/main/skills/.curated/removed-skill',
        frontmatter: { name: 'removed-skill', description: 'Gone' },
        installed: true,
      },
      {
        id: 'local-custom',
        installId: 'local-custom',
        displayName: 'Local Custom',
        description: 'Local only',
        source: 'local',
        frontmatter: { name: 'local-custom', description: 'Local only' },
        installed: true,
      },
    ];

    const checks = await checkSkillUpdates(installed, fetchText);
    expect(checks.map((item) => [item.skillId, item.status])).toEqual([
      ['same-skill', 'up-to-date'],
      ['outdated-skill', 'update-available'],
      ['removed-skill', 'removed-upstream'],
      ['local-custom', 'unknown'],
    ]);
  });

  it('ranks Google skills by exact id, displayName, category, and description', () => {
    const skills = loadBundledGoogleSkills();
    const results = searchGoogleSkills('gemini-api', skills);

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].id).toBe('gemini-api');

    const cloudRunResults = searchGoogleSkills('cloud run', skills);
    expect(cloudRunResults.slice(0, 5).some((skill) => skill.id === 'cloud-run-basics')).toBe(true);
  });
});
