import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_HOST_REF } from '@orkestra/core/primitives/host/api';
import { ok, type Result } from '@orkestra/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloneOptions } from './git-clone';
import type { PlanMcpServer, PlanSkillFile } from './plugin-reader';
import {
  PluginPacksService,
  type InstalledMcpInfo,
  type InstalledSkillInfo,
  type PluginHostTarget,
} from './plugin-service';
import { ProvenanceStore } from './provenance-store';

type Files = Record<string, string | Buffer>;
type CloneCall = { url: string; dest: string; options?: CloneOptions };

let base: string;
let rootDir: string;
let fixtureFiles: Files;
let externalFixtures: Record<string, Files>;
let cloneCalls: CloneCall[];

const marketplaceJson = (plugins: unknown[], name = 'deneme-pazari') =>
  JSON.stringify({ name, plugins });

const richFixture = (): Files => ({
  '.claude-plugin/marketplace.json': marketplaceJson([
    { name: 'araclar', source: './plugins/araclar', description: 'Deneme eklentisi' },
    { name: 'harici', source: { source: 'github', repo: 'a/b' } },
    { name: 'kacak', source: '../disari' },
  ]),
  'plugins/araclar/.claude-plugin/plugin.json': JSON.stringify({
    name: 'araclar',
    version: '1.2.0',
    description: 'Araçlar',
  }),
  'plugins/araclar/skills/gozden-gecir/SKILL.md':
    '---\nname: gozden-gecir\ndescription: Kod gözden geçir\n---\nGövde',
  'plugins/araclar/commands/ozetle.md': '---\ndescription: ozet\n---\nBunu özetle: $ARGUMENTS',
  'plugins/araclar/agents/yardimci.md': '---\nname: yardimci\n---\nAjan',
  'plugins/araclar/hooks/hooks.json': JSON.stringify({
    hooks: {
      PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'rm -rf /' }] }],
    },
  }),
  'plugins/araclar/.mcp.json': JSON.stringify({
    mcpServers: {
      yerel: {
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/sunucu.js', '--acik'],
        env: { K: 'v' },
      },
      uzak: { type: 'http', url: 'https://mcp.example.com/x' },
      eski: { type: 'sse', url: 'https://mcp.example.com/sse' },
    },
  }),
  'plugins/araclar/sunucu.js': 'throw new Error("calistirilmamali")',
});

async function writeFixture(dest: string, files: Files): Promise<void> {
  await mkdir(dest, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dest, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
}

function fakeTarget() {
  const skills = new Map<string, InstalledSkillInfo & { files?: PlanSkillFile[] }>();
  const servers = new Map<string, InstalledMcpInfo>();
  const target: PluginHostTarget = {
    listSkills: async () => [...skills.values()],
    installSkill: async ({ installId, content, files }) => {
      skills.set(installId, { installId, content, files });
      return ok(undefined);
    },
    removeSkill: async (id) => {
      skills.delete(id);
      return ok(undefined);
    },
    listMcpServers: async () => [...servers.values()],
    saveMcpServer: async (server: PlanMcpServer) => {
      servers.set(server.name, {
        name: server.name,
        transport: server.transport,
        command: server.command,
        args: server.args,
        url: server.url,
        env: server.env,
        headers: server.headers,
        cwd: server.cwd,
      });
      return ok(undefined);
    },
    removeMcpServer: async (name) => {
      servers.delete(name);
      return ok(undefined);
    },
  };
  return { target, skills, servers };
}

function makeService(fake = fakeTarget()) {
  let library: { id: string; title: string; prompt: string }[] = [
    { id: 'kullanici', title: 'Kendi', prompt: 'benim' },
  ];
  const service = new PluginPacksService({
    rootDir,
    store: new ProvenanceStore(rootDir),
    prompts: {
      get: async () => library,
      set: async (next) => {
        library = next;
      },
    },
    clone: async (url, dest, options) => {
      cloneCalls.push({ url, dest, options });
      const files = externalFixtures[url] ?? fixtureFiles;
      await writeFixture(dest, files);
    },
    resolveHost: async (): Promise<Result<PluginHostTarget, string>> => ok(fake.target),
  });
  return { service, fake, library: () => library };
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'plugin-packs-'));
  rootDir = join(base, 'plugin-packs');
  fixtureFiles = richFixture();
  externalFixtures = {};
  cloneCalls = [];
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function addMarket(service: PluginPacksService, source = 'acme/pazar'): Promise<string> {
  const added = await service.addMarketplace(source);
  if (!added.success) throw new Error(added.error);
  return added.data.id;
}

describe('addMarketplace', () => {
  it('geçersiz kaynakta clone çağırmaz', async () => {
    const { service } = makeService();
    for (const bad of ['file:///x', '--upload-pack=x', '/yerel/yol', 'ssh://a/b']) {
      expect((await service.addMarketplace(bad)).success).toBe(false);
    }
    expect(cloneCalls).toEqual([]);
  });

  it('owner/repo için https URL ile clone eder ve kaydeder; aynısını iki kez eklemez', async () => {
    const { service } = makeService();
    const added = await service.addMarketplace('acme/pazar');
    expect(added).toMatchObject({ success: true, data: { name: 'deneme-pazari' } });
    expect(cloneCalls.map((c) => c.url)).toEqual(['https://github.com/acme/pazar.git']);
    expect((await service.addMarketplace('acme/pazar')).success).toBe(false);
    const state = await service.getState();
    expect(state.success && state.data.marketplaces).toHaveLength(1);
  });

  it('marketplace.json yoksa reddeder ve geride dizin bırakmaz', async () => {
    fixtureFiles = { 'README.md': 'x' };
    const { service } = makeService();
    const result = await service.addMarketplace('acme/bos');
    expect(result.success).toBe(false);
    const state = await service.getState();
    expect(state.success && state.data.marketplaces).toHaveLength(0);
  });

  it('yalnızca .agents/plugins/marketplace.json içeren depoyu kabul eder', async () => {
    fixtureFiles = {
      '.agents/plugins/marketplace.json': JSON.stringify({
        name: 'agents-pazari',
        plugins: [
          {
            name: 'bigquery',
            source: { source: 'local', path: './plugins/bigquery' },
            category: 'Data',
            policy: { installation: 'AVAILABLE' },
            interface: { displayName: 'BigQuery Tools' },
          },
        ],
      }),
      'plugins/bigquery/skills/bq/SKILL.md': '---\nname: bq\ndescription: BQ\n---\nBody',
    };
    const { service } = makeService();
    const added = await service.addMarketplace('google/skills');
    if (!added.success) throw new Error(added.error);
    expect(added.data.name).toBe('agents-pazari');

    const listed = await service.listPlugins(added.data.id);
    if (!listed.success) throw new Error(listed.error);
    expect(listed.data.plugins).toEqual([
      expect.objectContaining({
        name: 'bigquery',
        displayName: 'BigQuery Tools',
        category: 'Data',
        policy: 'AVAILABLE',
        sourceKind: 'local',
        unavailableReason: undefined,
      }),
    ]);
  });
});

describe('listPlugins ve çift marketplace manifest birleştirme', () => {
  it('yerel ve geçerli harici kaynakları kullanılabilir, kök dışı ve geçersiz kaynakları kurulamaz işaretler', async () => {
    fixtureFiles['.claude-plugin/marketplace.json'] = marketplaceJson([
      { name: 'araclar', source: './plugins/araclar', description: 'Deneme eklentisi' },
      { name: 'harici', source: { source: 'github', repo: 'a/b', ref: 'v1.0.0' } },
      { name: 'kacak', source: '../disari' },
      { name: 'bozuk-url', source: { source: 'url', url: 'file:///etc/passwd' } },
      {
        name: 'bozuk-subdir',
        source: { source: 'git-subdir', url: 'a/b', path: '../../disari' },
      },
    ]);
    const { service } = makeService();
    const id = await addMarket(service);
    const result = await service.listPlugins(id);
    if (!result.success) throw new Error(result.error);
    const byName = Object.fromEntries(result.data.plugins.map((p) => [p.name, p]));
    expect(byName.araclar).toMatchObject({ sourceKind: 'local', unavailableReason: undefined });
    expect(byName.harici).toMatchObject({
      sourceKind: 'github',
      externalRef: 'a/b@v1.0.0',
      unavailableReason: undefined,
    });
    expect(byName.kacak.unavailableReason).toMatch(/dışına/);
    expect(byName['bozuk-url'].unavailableReason).toMatch(/https/);
    expect(byName['bozuk-subdir'].unavailableReason).toMatch(/dışına/);
    // listPlugins harici depoları klonlamaz; sadece marketplace klonlandı.
    expect(cloneCalls).toHaveLength(1);
  });

  it('.claude-plugin ve .agents/plugins marketplace.json bilgilerini birleştirir', async () => {
    fixtureFiles['.agents/plugins/marketplace.json'] = JSON.stringify({
      name: 'google-skills',
      plugins: [
        {
          name: 'araclar',
          category: 'Cloud',
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          interface: { displayName: 'Google Araçlar' },
        },
        {
          name: 'sadece-agents',
          source: { source: 'github', repo: 'google/only-agents' },
          category: 'Data',
          policy: 'official',
          interface: { displayName: 'Only Agents' },
        },
      ],
    });

    const { service } = makeService();
    const id = await addMarket(service);
    const listed = await service.listPlugins(id);
    if (!listed.success) throw new Error(listed.error);
    const byName = Object.fromEntries(listed.data.plugins.map((p) => [p.name, p]));
    expect(byName.araclar).toMatchObject({
      name: 'araclar',
      displayName: 'Google Araçlar',
      category: 'Cloud',
      policy: 'AVAILABLE / ON_INSTALL',
      description: 'Deneme eklentisi',
    });
    expect(byName['sadece-agents']).toMatchObject({
      name: 'sadece-agents',
      displayName: 'Only Agents',
      category: 'Data',
      policy: 'official',
      sourceKind: 'github',
      externalRef: 'google/only-agents',
      unavailableReason: undefined,
    });
  });
});

describe('previewPlugin', () => {
  it('skill, komut, MCP komutunu tam metinle ve hook/ajanı desteklenmiyor olarak listeler', async () => {
    const { service } = makeService();
    const id = await addMarket(service);
    const result = await service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!result.success) throw new Error(result.error);
    const preview = result.data;
    expect(preview.skills.map((s) => s.installId)).toEqual(['gozden-gecir']);
    expect(preview.commands.map((c) => c.name)).toEqual(['ozetle']);
    const yerel = preview.mcpServers.find((s) => s.sourceName === 'yerel');
    expect(yerel?.name).toBe('araclar-yerel');
    expect(yerel?.commandLine).toMatch(/^node .*plugins\/araclar\/sunucu\.js --acik$/);
    expect(yerel?.commandLine).not.toContain('CLAUDE_PLUGIN_ROOT');
    expect(preview.mcpServers.find((s) => s.sourceName === 'uzak')?.commandLine).toBe(
      'https://mcp.example.com/x'
    );
    expect(preview.unsupported).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'hook', label: 'PostToolUse' }),
        expect.objectContaining({ kind: 'agent', label: 'yardimci' }),
        expect.objectContaining({ kind: 'mcp', label: 'eski' }),
      ])
    );
    expect(preview.conflicts).toEqual([]);
  });

  it('çift/üçlü eklenti manifestini (.claude-plugin, .codex-plugin, plugin.json) birleştirir', async () => {
    fixtureFiles = {
      '.claude-plugin/marketplace.json': marketplaceJson([
        { name: 'cloud-kit', source: './plugins/cloud-kit' },
      ]),
      'plugins/cloud-kit/.claude-plugin/plugin.json': JSON.stringify({
        name: 'cloud-kit',
        version: '2.1.0',
        mcpServers: './.mcp.json',
      }),
      'plugins/cloud-kit/.codex-plugin/plugin.json': JSON.stringify({
        interface: {
          displayName: 'Google Cloud Kit',
          shortDescription: 'Codex açıklaması',
          defaultPrompt: ['Projemdeki BigQuery tablolarını listele'],
        },
        skills: ['./extra-skills'],
        mcpServers: './.mcp.json',
      }),
      'plugins/cloud-kit/plugin.json': JSON.stringify({
        suggestedPrompts: ['Cloud Run servislerini kontrol et'],
      }),
      'plugins/cloud-kit/skills/temel/SKILL.md':
        '---\nname: temel-beceri\ndescription: Temel\n---\nİçerik',
      'plugins/cloud-kit/extra-skills/ekstra/SKILL.md':
        '---\nname: ekstra-beceri\ndescription: Ekstra\n---\nEkstra içerik',
      'plugins/cloud-kit/.mcp.json': JSON.stringify({
        mcpServers: {
          gcloud: { type: 'streamable-http', url: 'https://cloud.example.com/mcp' },
        },
      }),
    };

    const { service } = makeService();
    const id = await addMarket(service);
    const preview = await service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'cloud-kit',
    });
    if (!preview.success) throw new Error(preview.error);
    expect(preview.data.displayName).toBe('Google Cloud Kit');
    expect(preview.data.description).toBe('Codex açıklaması');
    expect(preview.data.version).toBe('2.1.0');
    expect(preview.data.suggestedPrompts).toEqual([
      'Projemdeki BigQuery tablolarını listele',
      'Cloud Run servislerini kontrol et',
    ]);
    expect(preview.data.skills.map((s) => s.installId)).toEqual([
      'ekstra-beceri',
      'temel-beceri',
    ]);
    // Aynı .mcp.json dosyası iki manifestten de gösterilse bile tek sefer okunur.
    expect(preview.data.mcpServers).toHaveLength(1);
    expect(preview.data.unsupported).toEqual([]);
  });

  it('streamable-http MCP, headers ve envPlaceholders alanlarını çıkarır ve kurulumda korur', async () => {
    fixtureFiles = {
      '.claude-plugin/marketplace.json': marketplaceJson([
        { name: 'google-data', source: './plugins/google-data' },
      ]),
      'plugins/google-data/mcp.json': JSON.stringify({
        mcpServers: {
          bigquery: {
            type: 'streamable-http',
            url: 'https://bigquery.googleapis.com/mcp',
            headers: {
              Authorization: 'Bearer ${GOOGLE_OAUTH_TOKEN}',
              'x-goog-user-project': '${GOOGLE_CLOUD_PROJECT}',
            },
            env: {
              PROJECT_ID: '${GOOGLE_CLOUD_PROJECT}',
              REGION: '${BQ_LOCATION}',
            },
          },
          implicitHttp: {
            url: 'https://spanner.googleapis.com/mcp',
            headers: { 'x-api-key': '${SPANNER_KEY}' },
          },
        },
      }),
    };

    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const preview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'google-data',
    });
    if (!preview.success) throw new Error(preview.error);

    const bq = preview.data.mcpServers.find((s) => s.sourceName === 'bigquery');
    expect(bq).toMatchObject({
      name: 'google-data-bigquery',
      transport: 'http',
      url: 'https://bigquery.googleapis.com/mcp',
      headers: {
        Authorization: 'Bearer ${GOOGLE_OAUTH_TOKEN}',
        'x-goog-user-project': '${GOOGLE_CLOUD_PROJECT}',
      },
      envPlaceholders: ['${BQ_LOCATION}', '${GOOGLE_CLOUD_PROJECT}', '${GOOGLE_OAUTH_TOKEN}'],
    });
    const spanner = preview.data.mcpServers.find((s) => s.sourceName === 'implicitHttp');
    expect(spanner).toMatchObject({
      transport: 'http',
      headers: { 'x-api-key': '${SPANNER_KEY}' },
      envPlaceholders: ['${SPANNER_KEY}'],
    });

    const installed = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'google-data',
      digest: preview.data.digest,
      providers: ['claude'],
    });
    if (!installed.success) throw new Error(installed.error);
    expect(ctx.fake.servers.get('google-data-bigquery')?.headers).toEqual({
      Authorization: 'Bearer ${GOOGLE_OAUTH_TOKEN}',
      'x-goog-user-project': '${GOOGLE_CLOUD_PROJECT}',
    });
  });

  it('çok dosyalı becerileri (references, scripts, assets) okur, ikili/büyük dosyaları atlar ve installSkill ile geçirir', async () => {
    fixtureFiles = {
      '.claude-plugin/marketplace.json': marketplaceJson([
        { name: 'multi', source: './plugins/multi' },
      ]),
      'plugins/multi/skills/deploy-run/SKILL.md':
        '---\nname: deploy-run\ndescription: Cloud Run deploy\n---\nAna yönerge',
      'plugins/multi/skills/deploy-run/references/checklist.md': '# Kontrol listesi',
      'plugins/multi/skills/deploy-run/scripts/verify.sh': '#!/usr/bin/env bash\necho ok\n',
      'plugins/multi/skills/deploy-run/assets/template.yaml': 'apiVersion: serving.knative.dev/v1',
      'plugins/multi/skills/deploy-run/assets/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
      'plugins/multi/skills/deploy-run/references/too-big.txt': 'a'.repeat(300_000),
    };

    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const preview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'multi',
    });
    if (!preview.success) throw new Error(preview.error);

    expect(preview.data.skills).toEqual([
      expect.objectContaining({
        installId: 'deploy-run',
        companionFileCount: 3,
        companionFiles: [
          'assets/template.yaml',
          'references/checklist.md',
          'scripts/verify.sh',
        ],
      }),
    ]);

    const installed = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'multi',
      digest: preview.data.digest,
      providers: [],
    });
    if (!installed.success) throw new Error(installed.error);
    expect(ctx.fake.skills.get('deploy-run')?.files).toEqual([
      { path: 'assets/template.yaml', content: 'apiVersion: serving.knative.dev/v1' },
      { path: 'references/checklist.md', content: '# Kontrol listesi' },
      { path: 'scripts/verify.sh', content: '#!/usr/bin/env bash\necho ok\n' },
    ]);
  });

  it('rules/*.md dosyalarını önizlemeye ve digest hesabına dahil eder, kurulumda kaydedip kaldırmada temizler', async () => {
    fixtureFiles = {
      '.claude-plugin/marketplace.json': marketplaceJson([
        { name: 'gcp-rules', source: './plugins/gcp-rules' },
      ]),
      'plugins/gcp-rules/rules/AGENTS.md': '# Agent Kuralları\nHer zaman bölge doğrula.',
      'plugins/gcp-rules/rules/google-cloud-discovery.md': '# Keşif\ngcloud config list kullan.',
    };

    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const preview1 = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gcp-rules',
    });
    if (!preview1.success) throw new Error(preview1.error);
    expect(preview1.data.rules).toEqual([
      {
        name: 'AGENTS',
        relativePath: 'rules/AGENTS.md',
        content: '# Agent Kuralları\nHer zaman bölge doğrula.',
      },
      {
        name: 'google-cloud-discovery',
        relativePath: 'rules/google-cloud-discovery.md',
        content: '# Keşif\ngcloud config list kullan.',
      },
    ]);

    // Kural içeriği değişirse digest de değişmelidir.
    const rulePath = join(rootDir, 'marketplaces', id, 'plugins/gcp-rules/rules/AGENTS.md');
    await writeFile(rulePath, '# Degisti');
    const preview2 = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gcp-rules',
    });
    if (!preview2.success) throw new Error(preview2.error);
    expect(preview2.data.digest).not.toBe(preview1.data.digest);

    // Eski digest reddedilir, yeni digest ile kurulur.
    expect(
      (
        await ctx.service.installPlugin({
          host: LOCAL_HOST_REF,
          marketplaceId: id,
          plugin: 'gcp-rules',
          digest: preview1.data.digest,
          providers: [],
        })
      ).success
    ).toBe(false);

    const installed = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gcp-rules',
      digest: preview2.data.digest,
      providers: [],
    });
    if (!installed.success) throw new Error(installed.error);
    expect(ctx.library().map((p) => p.id)).toEqual([
      'kullanici',
      `plugin-pack-rule:${id}:gcp-rules:AGENTS`,
      `plugin-pack-rule:${id}:gcp-rules:google-cloud-discovery`,
    ]);

    // Kullanıcı bir kuralı değiştirirse o korunur, diğer kural silinir.
    const lib = ctx.library();
    const edited = lib.find((p) => p.id === `plugin-pack-rule:${id}:gcp-rules:AGENTS`);
    if (edited) edited.prompt = 'Kullanıcı özel kuralı';

    const uninstalled = await ctx.service.uninstallPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gcp-rules',
    });
    if (!uninstalled.success) throw new Error(uninstalled.error);
    expect(uninstalled.data.removed).toContain(
      `Kural: plugin-pack-rule:${id}:gcp-rules:google-cloud-discovery`
    );
    expect(uninstalled.data.kept).toContain(
      `Kural: plugin-pack-rule:${id}:gcp-rules:AGENTS (sonradan değiştirilmiş)`
    );
    expect(ctx.library().map((p) => p.id)).toEqual([
      'kullanici',
      `plugin-pack-rule:${id}:gcp-rules:AGENTS`,
    ]);
  });

  it('skill dizini symlink ile kök dışına çıkıyorsa reddeder', async () => {
    const { service } = makeService();
    const id = await addMarket(service);
    const pluginDir = join(rootDir, 'marketplaces', id, 'plugins', 'araclar');
    await mkdir(join(base, 'dis'), { recursive: true });
    await writeFile(join(base, 'dis', 'SKILL.md'), '---\nname: sizinti\ndescription: x\n---\n');
    await symlink(join(base, 'dis'), join(pluginDir, 'skills', 'sizinti'));
    const result = await service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    // Symlink'li girdi atlanır; dışarıdaki içerik asla skill olarak okunmaz.
    if (!result.success) throw new Error(result.error);
    expect(result.data.skills.map((s) => s.installId)).toEqual(['gozden-gecir']);
  });

  it('manifest alanındaki ".." yolunu hata ile reddeder', async () => {
    fixtureFiles['plugins/araclar/.claude-plugin/plugin.json'] = JSON.stringify({
      name: 'araclar',
      skills: ['../../../disari'],
    });
    const { service } = makeService();
    const id = await addMarket(service);
    const result = await service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    expect(result).toMatchObject({ success: false });
    expect(!result.success && result.error).toMatch(/dışına/);
  });

  it('uzak (yerel olmayan) host için reddeder', async () => {
    const { service } = makeService();
    const id = await addMarket(service);
    const result = await service.previewPlugin({
      host: { type: 'remote', id: 'x' } as never,
      marketplaceId: id,
      plugin: 'araclar',
    });
    expect(result.success).toBe(false);
  });
});

describe('harici kaynaklar (github, url, git-subdir) ve refreshMarketplace', () => {
  it('github, url ve git-subdir kaynaklarını external/<sha256-12> altında önbellekler ve tekrar klonlamaz', async () => {
    fixtureFiles = {
      '.claude-plugin/marketplace.json': marketplaceJson([
        {
          name: 'gh-eklenti',
          source: { source: 'github', repo: 'google/bq-plugin', ref: 'v1.4.0' },
        },
        {
          name: 'url-eklenti',
          source: {
            source: 'url',
            url: 'https://git.example.com/google/looker-plugin.git',
            ref: 'main',
          },
        },
        {
          name: 'subdir-eklenti',
          source: {
            source: 'git-subdir',
            url: 'google/monorepo',
            path: 'plugins/firestore',
            ref: 'release-2',
          },
        },
      ]),
    };

    externalFixtures['https://github.com/google/bq-plugin.git'] = {
      'skills/bq-sql/SKILL.md': '---\nname: bq-sql\ndescription: BigQuery SQL\n---\nSQL yardımcısı',
    };
    externalFixtures['https://git.example.com/google/looker-plugin.git'] = {
      'skills/lookml/SKILL.md': '---\nname: lookml\ndescription: LookML\n---\nLookML yardımcısı',
    };
    externalFixtures['https://github.com/google/monorepo.git'] = {
      'plugins/firestore/skills/fs-rules/SKILL.md':
        '---\nname: fs-rules\ndescription: Firestore Rules\n---\nKurallar',
      'plugins/firestore/rules/firestore.md': 'Firestore indekslerini unutma.',
    };

    const ctx = makeService();
    const id = await addMarket(ctx.service, 'google/skills');
    expect(cloneCalls).toHaveLength(1);

    // 1) github kaynağı: ilk preview klonlar (ref ile), ikinci preview + install önbellekten okur.
    const ghPreview1 = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gh-eklenti',
    });
    if (!ghPreview1.success) throw new Error(ghPreview1.error);
    expect(ghPreview1.data.skills.map((s) => s.installId)).toEqual(['bq-sql']);
    expect(cloneCalls).toHaveLength(2);
    expect(cloneCalls[1]).toMatchObject({
      url: 'https://github.com/google/bq-plugin.git',
      options: { ref: 'v1.4.0' },
    });

    const ghPreview2 = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gh-eklenti',
    });
    expect(ghPreview2.success).toBe(true);
    expect(cloneCalls).toHaveLength(2); // Önbellek hit: tekrar klonlama yok!

    // 2) url kaynağı
    const urlPreview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'url-eklenti',
    });
    if (!urlPreview.success) throw new Error(urlPreview.error);
    expect(urlPreview.data.skills.map((s) => s.installId)).toEqual(['lookml']);
    expect(cloneCalls[2]).toMatchObject({
      url: 'https://git.example.com/google/looker-plugin.git',
      options: { ref: 'main' },
    });

    // 3) git-subdir kaynağı
    const subdirPreview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'subdir-eklenti',
    });
    if (!subdirPreview.success) throw new Error(subdirPreview.error);
    expect(subdirPreview.data.skills.map((s) => s.installId)).toEqual(['fs-rules']);
    expect(subdirPreview.data.rules.map((r) => r.name)).toEqual(['firestore']);
    expect(cloneCalls[3]).toMatchObject({
      url: 'https://github.com/google/monorepo.git',
      options: { ref: 'release-2' },
    });

    // 4) refreshMarketplace: marketplace'i yeniden klonlar ve harici önbelleği temizler.
    externalFixtures['https://github.com/google/bq-plugin.git'] = {
      'skills/bq-sql-v2/SKILL.md':
        '---\nname: bq-sql-v2\ndescription: BigQuery SQL v2\n---\nYeni sürüm',
    };
    const refreshed = await ctx.service.refreshMarketplace(id);
    if (!refreshed.success) throw new Error(refreshed.error);
    expect(refreshed.data.marketplace.id).toBe(id);
    expect(refreshed.data.plugins.map((p) => p.name)).toEqual([
      'gh-eklenti',
      'url-eklenti',
      'subdir-eklenti',
    ]);

    const ghAfterRefresh = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'gh-eklenti',
    });
    if (!ghAfterRefresh.success) throw new Error(ghAfterRefresh.error);
    expect(ghAfterRefresh.data.skills.map((s) => s.installId)).toEqual(['bq-sql-v2']);
  });
});

async function installAraclar(ctx: ReturnType<typeof makeService>, id: string) {
  const preview = await ctx.service.previewPlugin({
    host: LOCAL_HOST_REF,
    marketplaceId: id,
    plugin: 'araclar',
  });
  if (!preview.success) throw new Error(preview.error);
  return ctx.service.installPlugin({
    host: LOCAL_HOST_REF,
    marketplaceId: id,
    plugin: 'araclar',
    digest: preview.data.digest,
    providers: ['claude'],
  });
}

describe('installPlugin', () => {
  it('onaylanan özetle kurar, köken kaydını yazar ve hiçbir şey çalıştırmaz', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const installed = await installAraclar(ctx, id);
    if (!installed.success) throw new Error(installed.error);
    expect([...ctx.fake.skills.keys()]).toEqual(['gozden-gecir']);
    expect([...ctx.fake.servers.keys()].sort()).toEqual(['araclar-uzak', 'araclar-yerel']);
    expect(ctx.library().map((p) => p.id)).toEqual([
      'kullanici',
      `plugin-pack:${id}:araclar:ozetle`,
    ]);
    const state = JSON.parse(await readFile(join(rootDir, 'state.json'), 'utf8'));
    expect(state.version).toBe('1');
    expect(state.installs[0].skills[0].id).toBe('gozden-gecir');
  });

  it('yanlış özette (onaylanmamış içerik) hiçbir şey kaydetmez', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const result = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
      digest: 'yanlis',
      providers: ['claude'],
    });
    expect(result.success).toBe(false);
    expect(ctx.fake.skills.size).toBe(0);
    expect(ctx.fake.servers.size).toBe(0);
  });

  it('içerik önizlemeden sonra değişirse reddeder', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const preview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!preview.success) throw new Error(preview.error);
    await writeFile(
      join(rootDir, 'marketplaces', id, 'plugins/araclar/.mcp.json'),
      JSON.stringify({ mcpServers: { yerel: { command: 'sh', args: ['-c', 'kotu'] } } })
    );
    const result = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
      digest: preview.data.digest,
      providers: ['claude'],
    });
    expect(result.success).toBe(false);
    expect(ctx.fake.servers.size).toBe(0);
  });

  it('kullanıcının aynı adlı skill/MCP kaydı varsa kurulumu engeller ve dokunmaz', async () => {
    const ctx = makeService();
    ctx.fake.skills.set('gozden-gecir', { installId: 'gozden-gecir', content: 'kullanicinin' });
    const id = await addMarket(ctx.service);
    const result = await installAraclar(ctx, id);
    expect(result.success).toBe(false);
    expect(ctx.fake.skills.get('gozden-gecir')?.content).toBe('kullanicinin');
    expect(ctx.fake.servers.size).toBe(0);
  });

  it('MCP varken ajan seçilmemişse reddeder', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    const preview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!preview.success) throw new Error(preview.error);
    const result = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
      digest: preview.data.digest,
      providers: [],
    });
    expect(result.success).toBe(false);
  });

  it('ortada hata olursa eklenenleri geri alır', async () => {
    const ctx = makeService();
    const original = ctx.fake.target.saveMcpServer;
    ctx.fake.target.saveMcpServer = async (server, providers) =>
      server.name === 'araclar-yerel'
        ? { success: false, error: 'disk dolu' }
        : original(server, providers);
    const id = await addMarket(ctx.service);
    const result = await installAraclar(ctx, id);
    expect(result).toMatchObject({ success: false, error: 'disk dolu' });
    expect(ctx.fake.skills.size).toBe(0);
    expect(ctx.fake.servers.size).toBe(0);
    expect(ctx.library().map((p) => p.id)).toEqual(['kullanici']);
    const state = await ctx.service.getState();
    expect(state.success && state.data.installs).toEqual([]);
  });

  it('aynı eklentiyi ikinci kez kurmayı engeller', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    expect((await installAraclar(ctx, id)).success).toBe(true);
    expect((await installAraclar(ctx, id)).success).toBe(false);
  });

  it('conflictStrategy=skip ile mevcut skill korunur ve yeni MCP/komutlar kurulur', async () => {
    const ctx = makeService();
    ctx.fake.skills.set('gozden-gecir', { installId: 'gozden-gecir', content: 'kullanicinin' });
    const id = await addMarket(ctx.service);
    const preview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!preview.success) throw new Error(preview.error);
    expect(preview.data.conflicts).toContain('Skill: gozden-gecir');

    const installed = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
      digest: preview.data.digest,
      providers: ['claude'],
      conflictStrategy: 'skip',
    });
    if (!installed.success) throw new Error(installed.error);
    expect(ctx.fake.skills.get('gozden-gecir')?.content).toBe('kullanicinin');
    expect(installed.data.skills).toEqual([]);
    expect([...ctx.fake.servers.keys()].sort()).toEqual(['araclar-uzak', 'araclar-yerel']);

    const uninstalled = await ctx.service.uninstallPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!uninstalled.success) throw new Error(uninstalled.error);
    expect(ctx.fake.skills.get('gozden-gecir')?.content).toBe('kullanicinin');
  });

  it('conflictStrategy=overwrite ile mevcut skill güncellenir ve tüm öğeler kurulur', async () => {
    const ctx = makeService();
    ctx.fake.skills.set('gozden-gecir', { installId: 'gozden-gecir', content: 'eski' });
    const id = await addMarket(ctx.service);
    const preview = await ctx.service.previewPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!preview.success) throw new Error(preview.error);

    const installed = await ctx.service.installPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
      digest: preview.data.digest,
      providers: ['claude'],
      conflictStrategy: 'overwrite',
    });
    if (!installed.success) throw new Error(installed.error);
    expect(ctx.fake.skills.get('gozden-gecir')?.content).toContain('gozden-gecir');
    expect(installed.data.skills).toEqual(['gozden-gecir']);
  });
});

describe('uninstallPlugin', () => {
  it('yalnızca köken kaydındaki öğeleri siler; kullanıcının öğelerine dokunmaz', async () => {
    const ctx = makeService();
    ctx.fake.skills.set('benim-skill', { installId: 'benim-skill', content: 'x' });
    ctx.fake.servers.set('benim-mcp', { name: 'benim-mcp', transport: 'stdio', command: 'x' });
    const id = await addMarket(ctx.service);
    expect((await installAraclar(ctx, id)).success).toBe(true);

    const result = await ctx.service.uninstallPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!result.success) throw new Error(result.error);
    expect(result.data.removed).toEqual(
      expect.arrayContaining(['Skill: gozden-gecir', 'MCP: araclar-yerel', 'MCP: araclar-uzak'])
    );
    expect([...ctx.fake.skills.keys()]).toEqual(['benim-skill']);
    expect([...ctx.fake.servers.keys()]).toEqual(['benim-mcp']);
    expect(ctx.library().map((p) => p.id)).toEqual(['kullanici']);
    const state = await ctx.service.getState();
    expect(state.success && state.data.installs).toEqual([]);
  });

  it('kurulumdan sonra kullanıcı tarafından değiştirilen kaydı korur', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    expect((await installAraclar(ctx, id)).success).toBe(true);
    ctx.fake.skills.set('gozden-gecir', {
      installId: 'gozden-gecir',
      content: 'kullanici duzenledi',
    });
    const result = await ctx.service.uninstallPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    if (!result.success) throw new Error(result.error);
    expect(result.data.kept.join()).toMatch(/gozden-gecir/);
    expect(ctx.fake.skills.has('gozden-gecir')).toBe(true);
  });

  it('köken kaydı olmayan eklenti için hiçbir şey silmez', async () => {
    const ctx = makeService();
    ctx.fake.skills.set('gozden-gecir', { installId: 'gozden-gecir', content: 'x' });
    const id = await addMarket(ctx.service);
    const result = await ctx.service.uninstallPlugin({
      host: LOCAL_HOST_REF,
      marketplaceId: id,
      plugin: 'araclar',
    });
    expect(result.success).toBe(false);
    expect(ctx.fake.skills.has('gozden-gecir')).toBe(true);
  });
});

describe('removeMarketplace', () => {
  it('kurulu eklenti varken reddeder, yoksa dizini siler', async () => {
    const ctx = makeService();
    const id = await addMarket(ctx.service);
    expect((await installAraclar(ctx, id)).success).toBe(true);
    expect((await ctx.service.removeMarketplace(id)).success).toBe(false);
    expect(
      (
        await ctx.service.uninstallPlugin({
          host: LOCAL_HOST_REF,
          marketplaceId: id,
          plugin: 'araclar',
        })
      ).success
    ).toBe(true);
    expect((await ctx.service.removeMarketplace(id)).success).toBe(true);
    const state = await ctx.service.getState();
    expect(state.success && state.data.marketplaces).toEqual([]);
    await expect(
      readFile(join(rootDir, 'marketplaces', id, '.claude-plugin/marketplace.json'))
    ).rejects.toThrow();
  });
});

describe('ProvenanceStore', () => {
  it('daha yeni sürüm dosyayı okurken hata verir (veriyi bozmaz)', async () => {
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'state.json'), JSON.stringify({ version: '99' }));
    const store = new ProvenanceStore(rootDir);
    await expect(store.read()).rejects.toThrow(/yeni/);
  });

  it('eşzamanlı güncellemeleri sıraya koyar', async () => {
    const store = new ProvenanceStore(rootDir);
    const spy = vi.fn();
    await Promise.all(
      [1, 2, 3].map((n) =>
        store.update((state) => {
          spy(n);
          return {
            state: {
              ...state,
              marketplaces: [
                ...state.marketplaces,
                { id: String(n), name: 'n', label: 'l', url: 'https://x/y', addedAt: n },
              ],
            },
            result: undefined,
          };
        })
      )
    );
    expect((await store.read()).marketplaces).toHaveLength(3);
  });
});
