import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userDataDir: string;

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
  },
}));

vi.mock('@orkestra/shared/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

describe('CatalogService', () => {
  beforeEach(async () => {
    userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orkestra-catalog-'));
  });

  afterEach(async () => {
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('loads bundled skills with Google Featured 20 first and without installed state merging', async () => {
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const catalog = await service.getSkillsCatalog();

    expect(catalog.version).toBe(3);
    expect(catalog.skills.length).toBeGreaterThanOrEqual(226);
    expect(catalog.skills.every((skill) => skill.installed === false)).toBe(true);
    const first20 = catalog.skills.slice(0, 20);
    expect(first20.every((skill) => skill.source === 'google' && skill.featured === true)).toBe(
      true
    );
    expect(first20.map((skill) => skill.featuredRank)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1)
    );
  });

  it('upgrades stale v2 disk cache to v3 bundled catalog including Google skills', async () => {
    const catalogDir = path.join(userDataDir, 'catalog');
    await fs.promises.mkdir(catalogDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(catalogDir, 'skills-catalog-index.json'),
      JSON.stringify({
        version: 2,
        lastUpdated: '2026-01-01T00:00:00.000Z',
        skills: [
          {
            id: 'legacy-only',
            displayName: 'Legacy Only',
            description: 'Old v2 cache',
            source: 'openai',
            frontmatter: { name: 'legacy-only', description: 'Old v2 cache' },
            installed: false,
          },
        ],
      })
    );
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const catalog = await service.getSkillsCatalog();

    expect(catalog.version).toBe(3);
    expect(catalog.skills.some((skill) => skill.source === 'google')).toBe(true);
    expect(catalog.skills.some((skill) => skill.id === 'gemini-api')).toBe(true);
  });

  it('resolves a cached skill to an agent-config install payload', async () => {
    const catalogDir = path.join(userDataDir, 'catalog');
    await fs.promises.mkdir(catalogDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(catalogDir, 'skills-catalog-index.json'),
      JSON.stringify({
        version: 3,
        lastUpdated: '2026-01-01T00:00:00.000Z',
        skills: [
          {
            id: 'cached-skill',
            displayName: 'Cached Skill',
            description: 'Cached description',
            source: 'openai',
            frontmatter: { name: 'cached-skill', description: 'Cached description' },
            installed: false,
            skillMdContent:
              '---\nname: cached-skill\ndescription: Cached description\n---\nUse it.\n',
          },
        ],
      })
    );
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const payload = await service.resolveSkillInstall('cached-skill');

    expect(payload).toMatchObject({
      id: 'cached-skill',
      installId: 'cached-skill',
      source: 'openai',
    });
    expect(payload.skillMdContent).toContain('---');
    expect(payload.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('fetches Google SKILL.md and companion files for getSkillContent and resolveSkillInstall', async () => {
    const { clearRepoTreeCache } = await import('./google-skills-source');
    clearRepoTreeCache();

    const skillMd = `---
name: gemini-api
description: Build apps with Gemini API
metadata:
  version: "2.1.0"
  publisher: google
---

# Gemini API
`;
    const refContent = '# Reference Guide\nUse streaming.';
    const fetchText = vi.fn(async (url: string) => {
      if (url.endsWith('/gemini-api/SKILL.md')) return skillMd;
      if (url.includes('/git/trees/main?recursive=1')) {
        return JSON.stringify({
          tree: [
            { path: 'skills/cloud/gemini-api/SKILL.md', type: 'blob', size: 120 },
            { path: 'skills/cloud/gemini-api/references/streaming.md', type: 'blob', size: 32 },
          ],
        });
      }
      if (url.endsWith('/gemini-api/references/streaming.md')) return refContent;
      throw new Error(`Unexpected URL: ${url}`);
    });

    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService(undefined, fetchText);

    const content = await service.getSkillContent('gemini-api');
    expect(content.skillMdContent).toBe(skillMd);
    expect(content.version).toBe('2.1.0');
    expect(content.publisher).toBe('google');
    expect(content.companionFilePaths).toEqual(['references/streaming.md']);
    expect(content.files).toEqual([{ path: 'references/streaming.md', content: refContent }]);
    expect(content.contentHash).toMatch(/^[a-f0-9]{64}$/);

    const payload = await service.resolveSkillInstall('gemini-api');
    expect(payload).toMatchObject({
      id: 'gemini-api',
      installId: 'gemini-api',
      source: 'google',
      repo: 'google/skills',
      version: '2.1.0',
      publisher: 'google',
      group: 'gemini',
      contentHash: content.contentHash,
      files: [{ path: 'references/streaming.md', content: refContent }],
    });
  });

  it('preserves bundled Google skills when refreshSkillsCatalog fails to fetch google/skills', async () => {
    const fetchText = vi.fn(async (url: string) => {
      if (url.includes('google/skills')) throw new Error('network down');
      if (url.includes('openai/skills')) return JSON.stringify([]);
      if (url.includes('anthropics/skills')) return JSON.stringify([]);
      throw new Error(`Unexpected URL: ${url}`);
    });

    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService(undefined, fetchText);

    const refreshed = await service.refreshSkillsCatalog();
    expect(refreshed.version).toBe(3);
    expect(refreshed.skills.filter((skill) => skill.source === 'google').length).toBe(226);
  });

  it('searches Google skills with scored matching and checks upstream updates', async () => {
    const { clearRepoTreeCache, computeContentHash } = await import('./google-skills-source');
    clearRepoTreeCache();

    const latestMd = `---
name: gemini-api
description: Build apps with Gemini API
metadata:
  version: "2.0.0"
---
Updated body
`;
    const fetchText = vi.fn(async (url: string) => {
      if (url.endsWith('/gemini-api/SKILL.md')) return latestMd;
      throw new Error(`HTTP 404 for ${url}`);
    });

    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService(undefined, fetchText);

    const results = await service.searchGoogleSkills('bigquery');
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((skill) => skill.source === 'google')).toBe(true);

    const updates = await service.checkSkillUpdates([
      {
        id: 'gemini-api',
        installId: 'gemini-api',
        displayName: 'Gemini API',
        description: 'Build apps with Gemini API',
        source: 'google',
        installedVersion: '1.0.0',
        contentHash: computeContentHash('old content'),
        frontmatter: { name: 'gemini-api', description: 'Build apps with Gemini API' },
        installed: true,
      },
    ]);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      skillId: 'gemini-api',
      installId: 'gemini-api',
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      status: 'update-available',
    });
  });

  it('returns the curated in-source MCP catalog by default', async () => {
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const catalog = await service.getMcpCatalog();

    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.find((entry) => entry.key === 'playwright')).toMatchObject({
      name: 'Playwright',
      defaultConfig: { command: 'npx' },
    });
  });
});

describe('MCP registry connection payloads', () => {
  it('keeps publisher namespaces distinct and resolves repository documentation', async () => {
    const { registryServerToCatalogEntry } = await import('./catalog-service');
    const make = (name: string) =>
      registryServerToCatalogEntry({
        name,
        repository: { url: 'https://github.com/vendor/mcp' },
        remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
      });
    expect(make('com.first/service')?.key).not.toEqual(make('com.second/service')?.key);
    expect(make('com.first/service')?.docsUrl).toBe('https://github.com/vendor/mcp');
  });

  it('preserves remote headers and distinguishes required credentials from optional defaults', async () => {
    const { registryServerToCatalogEntry } = await import('./catalog-service');
    const entry = registryServerToCatalogEntry({
      name: 'com.vendor/test',
      remotes: [
        {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: [
            { name: 'Authorization', isRequired: true, isSecret: true },
            { name: 'Region', default: 'eu' },
          ],
        },
      ],
    });
    expect(entry?.defaultConfig).toMatchObject({
      type: 'http',
      headers: { Authorization: 'YOUR_VALUE', Region: 'eu' },
    });
    expect(entry?.credentialKeys).toEqual([
      { key: 'Authorization', required: true },
      { key: 'Region', required: false },
    ]);
  });

  it('converts current npm and PyPI packages to pinned native launch commands', async () => {
    const { registryServerToCatalogEntry } = await import('./catalog-service');
    const entry = registryServerToCatalogEntry({
      name: 'com.vendor/npm',
      packages: [
        {
          registryType: 'npm',
          identifier: '@vendor/server',
          version: '1.2.3',
          environmentVariables: [{ name: 'API_KEY', isRequired: true }],
          packageArguments: [{ type: 'named', name: '--region', value: 'eu' }],
        },
      ],
    });
    expect(entry?.defaultConfig).toMatchObject({
      command: 'npx',
      args: ['-y', '@vendor/server@1.2.3', '--region', 'eu'],
      env: { API_KEY: 'YOUR_VALUE' },
    });
    const python = registryServerToCatalogEntry({
      name: 'com.vendor/python',
      packages: [{ registryType: 'pypi', identifier: 'workspace-mcp', version: '2.0.0' }],
    });
    expect(python?.defaultConfig).toMatchObject({ command: 'uvx', args: ['workspace-mcp==2.0.0'] });
  });

  it('does not offer incomplete endpoint templates or unsupported runtime arguments as ready connections', async () => {
    const { registryServerToCatalogEntry } = await import('./catalog-service');
    expect(
      registryServerToCatalogEntry({
        name: 'com.vendor/template',
        remotes: [{ url: 'https://{tenant}.example.com/mcp' }],
      })
    ).toBeNull();
    expect(
      registryServerToCatalogEntry({
        name: 'com.vendor/runtime',
        packages: [
          { registryType: 'npm', identifier: 'server', runtimeArguments: [{ value: '--special' }] },
        ],
      })
    ).toBeNull();
  });
});

describe('MCP registry pagination', () => {
  it('reads wrapped latest active servers on every page and caches only complete results', async () => {
    const { CatalogService } = await import('./catalog-service');
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          servers: [
            {
              server: {
                name: 'com.vendor/page-one',
                remotes: [{ url: 'https://example.com/one' }],
              },
            },
          ],
          metadata: { nextCursor: 'page:2' },
        })
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          servers: [
            {
              server: {
                name: 'com.vendor/page-two',
                remotes: [{ url: 'https://example.com/two' }],
              },
            },
            {
              server: { name: 'com.vendor/old', remotes: [{ url: 'https://example.com/old' }] },
              _meta: { 'io.modelcontextprotocol.registry/official': { isLatest: false } },
            },
          ],
          metadata: {},
        })
      );
    const service = new CatalogService(fetch);
    const entries = await service.getMcpCatalog({ featuredOnly: false, search: 'page' });
    expect(entries.map((entry) => entry.key)).toEqual([
      'com.vendor_page-one',
      'com.vendor_page-two',
    ]);
    expect(new URL(fetch.mock.calls[1][0]).searchParams.get('cursor')).toBe('page:2');
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('version')).toBe('latest');
    await service.getMcpCatalog({ featuredOnly: false, search: 'page' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reports registry failure instead of pretending an empty successful search', async () => {
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService(vi.fn().mockRejectedValue(new Error('offline')));
    await expect(
      service.getMcpCatalog({ featuredOnly: false, search: 'anything' })
    ).rejects.toThrow('MCP kataloğuna ulaşılamadı');
  });
});
