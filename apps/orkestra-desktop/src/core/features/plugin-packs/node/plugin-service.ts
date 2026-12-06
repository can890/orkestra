import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { HostRef } from '@orkestra/core/primitives/host/api';
import { err, ok, type Result } from '@orkestra/shared';
import { z } from 'zod';
import { parseMarketplaceSource } from '../api/marketplace-source';
import type {
  InstalledPluginSummary,
  Marketplace,
  MarketplaceDetail,
  MarketplacePlugin,
  PluginPacksState,
  PluginPreview,
  PluginSourceKind,
  UninstallResult,
} from '../api/schemas';
import { isValidGitRef, normalizeGitSourceUrl, type CloneFn } from './git-clone';
import {
  mcpFingerprint,
  readPluginPlan,
  sanitizeName,
  sha256,
  type PlanMcpServer,
  type PlanSkillFile,
  type PluginEntry,
  type PluginPlan,
} from './plugin-reader';
import type { InstallRecord, MarketplaceRecord, ProvenanceStore } from './provenance-store';
import { PluginPathError, readFileInside, resolveInside } from './safe-path';

const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_MARKETPLACE_PLUGINS = 500;
const CLAUDE_MARKETPLACE_PATH = '.claude-plugin/marketplace.json';
const AGENTS_MARKETPLACE_PATH = '.agents/plugins/marketplace.json';

export type PluginPromptStore = {
  get(): Promise<{ id: string; title: string; prompt: string }[]>;
  set(prompts: { id: string; title: string; prompt: string }[]): Promise<void>;
};

export type InstalledSkillInfo = { installId: string; content?: string };
export type InstalledMcpInfo = {
  name: string;
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  cwd?: string;
};

/** Skills ve MCP servislerinin üstündeki, host başına ince bağdaştırıcı. */
export type PluginHostTarget = {
  listSkills(): Promise<InstalledSkillInfo[]>;
  installSkill(skill: {
    installId: string;
    content: string;
    files?: PlanSkillFile[];
  }): Promise<Result<void, string>>;
  removeSkill(installId: string): Promise<Result<void, string>>;
  listMcpServers(): Promise<InstalledMcpInfo[]>;
  saveMcpServer(server: PlanMcpServer, providers: string[]): Promise<Result<void, string>>;
  removeMcpServer(name: string): Promise<Result<void, string>>;
};

export type PluginPacksServiceDeps = {
  /** `<userData>/plugin-packs` */
  rootDir: string;
  store: ProvenanceStore;
  prompts: PluginPromptStore;
  clone: CloneFn;
  resolveHost: (host: HostRef) => Promise<Result<PluginHostTarget, string>>;
  now?: () => number;
};

const rawMarketplacePluginSchema = z
  .object({
    name: z.string(),
    source: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
    displayName: z.string().optional(),
    description: z.string().optional(),
    version: z.string().optional(),
    category: z.string().optional(),
    policy: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
    interface: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const marketplaceManifestSchema = z
  .object({
    name: z.string().min(1).max(100),
    interface: z.record(z.string(), z.unknown()).optional(),
    plugins: z.array(rawMarketplacePluginSchema).max(MAX_MARKETPLACE_PLUGINS),
  })
  .passthrough();

type RawMarketplacePlugin = z.infer<typeof rawMarketplacePluginSchema>;

type NormalizedMarketplacePlugin = {
  name: string;
  source?: string | Record<string, unknown>;
  displayName?: string;
  description?: string;
  version?: string;
  category?: string;
  policy?: string;
  extras: Record<string, unknown>;
};

type NormalizedMarketplaceManifest = {
  name: string;
  plugins: NormalizedMarketplacePlugin[];
};

type ParsedPluginSource =
  | { kind: 'local'; rel: string; raw: string }
  | { kind: 'github'; url: string; ref?: string; externalRef: string; cacheKey: string }
  | { kind: 'url'; url: string; ref?: string; externalRef: string; cacheKey: string }
  | {
      kind: 'git-subdir';
      url: string;
      path: string;
      ref?: string;
      externalRef: string;
      cacheKey: string;
    };

export class PluginPacksService {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: PluginPacksServiceDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private marketplaceDir(id: string): string {
    return join(this.deps.rootDir, 'marketplaces', id);
  }

  private externalCacheDir(cacheKey: string): string {
    return join(this.deps.rootDir, 'external', cacheKey);
  }

  async getState(): Promise<Result<PluginPacksState, string>> {
    return this.guard(async () => {
      const state = await this.deps.store.read();
      return {
        marketplaces: state.marketplaces,
        installs: state.installs.map(toSummary),
      };
    });
  }

  async addMarketplace(source: string): Promise<Result<Marketplace, string>> {
    const parsed = parseMarketplaceSource(source);
    if (!parsed.success) return err(parsed.error);
    const id = `${sanitizeName(parsed.data.label).toLowerCase().slice(0, 40)}-${sha256(parsed.data.url).slice(0, 8)}`;
    return this.guard(async () => {
      const existing = (await this.deps.store.read()).marketplaces.find((m) => m.id === id);
      if (existing) throw new UserError('Bu marketplace zaten ekli.');

      const marketplacesDir = join(this.deps.rootDir, 'marketplaces');
      await mkdir(marketplacesDir, { recursive: true });
      const tmp = join(marketplacesDir, `.tmp-${randomBytes(6).toString('hex')}`);
      try {
        await this.deps.clone(parsed.data.url, tmp);
        const manifest = await readMarketplaceManifest(tmp);
        await rm(this.marketplaceDir(id), { recursive: true, force: true });
        await rename(tmp, this.marketplaceDir(id));
        const record: MarketplaceRecord = {
          id,
          name: manifest.name,
          label: parsed.data.label,
          url: parsed.data.url,
          addedAt: this.now,
        };
        await this.deps.store.update((state) => ({
          state: { ...state, marketplaces: [...state.marketplaces, record] },
          result: undefined,
        }));
        return record;
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }

  async removeMarketplace(id: string): Promise<Result<void, string>> {
    return this.guard(async () => {
      const state = await this.deps.store.read();
      if (!state.marketplaces.some((m) => m.id === id))
        throw new UserError('Marketplace bulunamadı.');
      if (state.installs.some((i) => i.marketplaceId === id)) {
        throw new UserError("Bu marketplace'ten kurulu eklentiler var; önce onları kaldırın.");
      }
      await this.deps.store.update((s) => ({
        state: { ...s, marketplaces: s.marketplaces.filter((m) => m.id !== id) },
        result: undefined,
      }));
      await rm(this.marketplaceDir(id), { recursive: true, force: true });
    });
  }

  async refreshMarketplace(marketplaceId: string): Promise<Result<MarketplaceDetail, string>> {
    return this.guard(async () => {
      const state = await this.deps.store.read();
      const existing = state.marketplaces.find((m) => m.id === marketplaceId);
      if (!existing) throw new UserError('Marketplace bulunamadı.');

      const targetDir = this.marketplaceDir(marketplaceId);
      const cacheKeysToClear = new Set<string>();
      try {
        const previousManifest = await readMarketplaceManifest(targetDir);
        for (const key of collectExternalCacheKeys(previousManifest)) cacheKeysToClear.add(key);
      } catch {
        // Eski dizin eksik veya bozuk olabilir; taze klonla devam et.
      }

      const marketplacesDir = join(this.deps.rootDir, 'marketplaces');
      await mkdir(marketplacesDir, { recursive: true });
      const tmp = join(marketplacesDir, `.tmp-${randomBytes(6).toString('hex')}`);
      let manifest: NormalizedMarketplaceManifest;
      try {
        await this.deps.clone(existing.url, tmp);
        manifest = await readMarketplaceManifest(tmp);
        for (const key of collectExternalCacheKeys(manifest)) cacheKeysToClear.add(key);
        await rm(targetDir, { recursive: true, force: true });
        await rename(tmp, targetDir);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }

      for (const cacheKey of cacheKeysToClear) {
        await rm(this.externalCacheDir(cacheKey), { recursive: true, force: true });
      }

      let updatedMarketplace = existing;
      if (manifest.name !== existing.name) {
        updatedMarketplace = { ...existing, name: manifest.name };
        await this.deps.store.update((s) => ({
          state: {
            ...s,
            marketplaces: s.marketplaces.map((m) =>
              m.id === marketplaceId ? updatedMarketplace : m
            ),
          },
          result: undefined,
        }));
      }

      const plugins = await this.buildPluginList(targetDir, marketplaceId, state.installs, manifest);
      return { marketplace: updatedMarketplace, plugins };
    });
  }

  async listPlugins(
    marketplaceId: string
  ): Promise<Result<{ plugins: MarketplacePlugin[] }, string>> {
    return this.guard(async () => {
      const state = await this.deps.store.read();
      const dir = this.requireMarketplace(state.marketplaces, marketplaceId);
      const manifest = await readMarketplaceManifest(dir);
      const plugins = await this.buildPluginList(dir, marketplaceId, state.installs, manifest);
      return { plugins };
    });
  }

  async previewPlugin(input: {
    host: HostRef;
    marketplaceId: string;
    plugin: string;
  }): Promise<Result<PluginPreview, string>> {
    return this.guard(async () => {
      const { plan, target } = await this.buildPlan(input);
      return { ...plan.preview, conflicts: await this.findConflicts(plan, target, input) };
    });
  }

  async installPlugin(input: {
    host: HostRef;
    marketplaceId: string;
    plugin: string;
    digest: string;
    providers: string[];
    conflictStrategy?: 'abort' | 'skip' | 'overwrite';
  }): Promise<Result<InstalledPluginSummary, string>> {
    return this.guard(async () => {
      const { plan, target } = await this.buildPlan(input);
      if (plan.preview.digest !== input.digest) {
        throw new UserError('Eklenti içeriği onaylanan özetten farklı; önizlemeyi yenileyin.');
      }
      const strategy = input.conflictStrategy ?? 'abort';
      const conflicts = await this.findConflicts(plan, target, input);
      if (conflicts.includes('Eklenti zaten kurulu')) {
        throw new UserError('Kurulum engellendi, çakışma var: Eklenti zaten kurulu');
      }
      if (strategy === 'abort' && conflicts.length > 0) {
        throw new UserError(`Kurulum engellendi, çakışma var: ${conflicts.join(', ')}`);
      }

      const existingSkillIds =
        strategy === 'skip'
          ? new Set((await target.listSkills()).map((s) => s.installId))
          : new Set<string>();
      const existingServerNames =
        strategy === 'skip'
          ? new Set((await target.listMcpServers()).map((s) => s.name))
          : new Set<string>();
      const existingPromptIds =
        strategy === 'skip'
          ? new Set((await this.deps.prompts.get()).map((p) => p.id))
          : new Set<string>();

      const skillsToInstall =
        strategy === 'skip'
          ? plan.skills.filter((s) => !existingSkillIds.has(s.installId))
          : plan.skills;
      const serversToInstall =
        strategy === 'skip'
          ? plan.mcpServers.filter((s) => !existingServerNames.has(s.name))
          : plan.mcpServers;
      const commandsToInstall =
        strategy === 'skip'
          ? plan.commands.filter((c) => !existingPromptIds.has(c.promptId))
          : plan.commands;
      const rulesToInstall =
        strategy === 'skip'
          ? plan.rules.filter((r) => !existingPromptIds.has(r.promptId))
          : plan.rules;

      if (serversToInstall.length > 0) {
        if (input.providers.length === 0) {
          throw new UserError('MCP sunucuları için en az bir ajan seçin.');
        }
        if (!input.providers.every((id) => PROVIDER_ID.test(id))) {
          throw new UserError('Geçersiz ajan kimliği.');
        }
      }

      const added = { skills: [] as string[], mcp: [] as string[], prompts: [] as string[] };
      try {
        for (const skill of skillsToInstall) {
          const result = await target.installSkill({
            installId: skill.installId,
            content: skill.content,
            files: skill.files,
          });
          if (!result.success) throw new UserError(result.error);
          added.skills.push(skill.installId);
        }
        for (const server of serversToInstall) {
          const result = await target.saveMcpServer(server, input.providers);
          if (!result.success) throw new UserError(result.error);
          added.mcp.push(server.name);
        }
        const promptEntries = [
          ...commandsToInstall.map((c) => ({ id: c.promptId, title: c.title, prompt: c.prompt })),
          ...rulesToInstall.map((r) => ({ id: r.promptId, title: r.title, prompt: r.content })),
        ];
        if (promptEntries.length > 0) {
          const library = await this.deps.prompts.get();
          const replacingIds = new Set(promptEntries.map((entry) => entry.id));
          const preserved = library.filter((item) => !replacingIds.has(item.id));
          await this.deps.prompts.set([...preserved, ...promptEntries]);
          added.prompts.push(...promptEntries.map((entry) => entry.id));
        }
      } catch (error) {
        await this.rollback(target, added);
        throw error;
      }

      const record: InstallRecord = {
        marketplaceId: input.marketplaceId,
        plugin: input.plugin,
        hostKey: hostKey(input.host),
        installedAt: this.now,
        skills: skillsToInstall.map((s) => ({ id: s.installId, hash: sha256(s.content) })),
        mcpServers: serversToInstall.map((s) => ({ id: s.name, hash: mcpFingerprint(s) })),
        prompts: [
          ...commandsToInstall.map((c) => ({ id: c.promptId, hash: sha256(c.prompt) })),
          ...rulesToInstall.map((r) => ({ id: r.promptId, hash: sha256(r.content) })),
        ],
      };
      try {
        await this.deps.store.update((state) => ({
          state: { ...state, installs: [...state.installs, record] },
          result: undefined,
        }));
      } catch (error) {
        await this.rollback(target, added);
        throw error;
      }
      return toSummary(record);
    });
  }

  async uninstallPlugin(input: {
    host: HostRef;
    marketplaceId: string;
    plugin: string;
  }): Promise<Result<UninstallResult, string>> {
    return this.guard(async () => {
      const target = await this.requireTarget(input.host);
      const key = hostKey(input.host);
      const state = await this.deps.store.read();
      const record = state.installs.find(
        (i) =>
          i.marketplaceId === input.marketplaceId && i.plugin === input.plugin && i.hostKey === key
      );
      if (!record) throw new UserError('Bu eklenti için köken kaydı yok; hiçbir şey silinmedi.');

      const removed: string[] = [];
      const kept: string[] = [];

      const skills = new Map((await target.listSkills()).map((s) => [s.installId, s]));
      for (const item of record.skills) {
        const current = skills.get(item.id);
        if (!current) continue;
        if (current.content !== undefined && sha256(current.content) !== item.hash) {
          kept.push(`Skill: ${item.id} (sonradan değiştirilmiş)`);
          continue;
        }
        const result = await target.removeSkill(item.id);
        if (!result.success) throw new UserError(result.error);
        removed.push(`Skill: ${item.id}`);
      }

      const servers = new Map((await target.listMcpServers()).map((s) => [s.name, s]));
      for (const item of record.mcpServers) {
        const current = servers.get(item.id);
        if (!current) continue;
        if (mcpFingerprint(current) !== item.hash) {
          kept.push(`MCP: ${item.id} (sonradan değiştirilmiş)`);
          continue;
        }
        const result = await target.removeMcpServer(item.id);
        if (!result.success) throw new UserError(result.error);
        removed.push(`MCP: ${item.id}`);
      }

      if (record.prompts.length > 0) {
        const library = await this.deps.prompts.get();
        const drop = new Set<string>();
        for (const item of record.prompts) {
          const current = library.find((p) => p.id === item.id);
          if (!current) continue;
          const label = item.id.startsWith('plugin-pack-rule:') ? 'Kural' : 'Komut';
          if (sha256(current.prompt) !== item.hash) {
            kept.push(`${label}: ${item.id} (sonradan değiştirilmiş)`);
            continue;
          }
          drop.add(item.id);
          removed.push(`${label}: ${item.id}`);
        }
        if (drop.size > 0) await this.deps.prompts.set(library.filter((p) => !drop.has(p.id)));
      }

      await this.deps.store.update((s) => ({
        state: {
          ...s,
          installs: s.installs.filter(
            (i) =>
              !(
                i.marketplaceId === record.marketplaceId &&
                i.plugin === record.plugin &&
                i.hostKey === record.hostKey
              )
          ),
        },
        result: undefined,
      }));
      return { removed, kept };
    });
  }

  private async buildPluginList(
    dir: string,
    marketplaceId: string,
    installs: InstallRecord[],
    manifest: NormalizedMarketplaceManifest
  ): Promise<MarketplacePlugin[]> {
    const plugins: MarketplacePlugin[] = [];
    for (const entry of manifest.plugins) {
      if (!PLUGIN_NAME.test(entry.name)) continue;
      let sourceKind: PluginSourceKind | undefined;
      let externalRef: string | undefined;
      let unavailableReason: string | undefined;
      try {
        const parsed = parsePluginSource(entry.source);
        sourceKind = parsed.kind;
        if (parsed.kind === 'local') {
          await locateLocalPlugin(dir, parsed);
        } else {
          externalRef = parsed.externalRef;
        }
      } catch (error) {
        unavailableReason = error instanceof Error ? error.message : String(error);
      }
      plugins.push({
        name: entry.name,
        displayName: entry.displayName,
        description: entry.description,
        version: entry.version,
        category: entry.category,
        policy: entry.policy,
        sourceKind,
        externalRef,
        unavailableReason,
        installed: installs.some(
          (i) => i.marketplaceId === marketplaceId && i.plugin === entry.name
        ),
      });
    }
    return plugins;
  }

  private async ensureExternalClone(url: string, cacheKey: string, ref?: string): Promise<string> {
    const cacheDir = this.externalCacheDir(cacheKey);
    try {
      if ((await stat(cacheDir)).isDirectory()) return cacheDir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const externalRoot = join(this.deps.rootDir, 'external');
    await mkdir(externalRoot, { recursive: true });
    const tmp = join(externalRoot, `.tmp-${randomBytes(6).toString('hex')}`);
    try {
      await this.deps.clone(url, tmp, ref ? { ref } : undefined);
      await rm(cacheDir, { recursive: true, force: true });
      await rename(tmp, cacheDir);
      return cacheDir;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  private async resolvePluginRoot(marketplaceDir: string, source: unknown): Promise<string> {
    const parsed = parsePluginSource(source);
    if (parsed.kind === 'local') {
      return locateLocalPlugin(marketplaceDir, parsed);
    }
    const repoDir = await this.ensureExternalClone(parsed.url, parsed.cacheKey, parsed.ref);
    if (parsed.kind !== 'git-subdir') return repoDir;

    const resolved = await resolveInside(repoDir, parsed.path);
    if (!resolved) throw new UserError(`Eklenti alt dizini bulunamadı: ${parsed.path}`);
    if (!(await stat(resolved)).isDirectory()) {
      throw new UserError('Eklenti alt dizini bir klasör değil.');
    }
    return resolved;
  }

  private async rollback(
    target: PluginHostTarget,
    added: { skills: string[]; mcp: string[]; prompts: string[] }
  ): Promise<void> {
    for (const id of added.skills) await target.removeSkill(id).catch(() => undefined);
    for (const name of added.mcp) await target.removeMcpServer(name).catch(() => undefined);
    if (added.prompts.length > 0) {
      const drop = new Set(added.prompts);
      const library = await this.deps.prompts.get().catch(() => null);
      if (library)
        await this.deps.prompts.set(library.filter((p) => !drop.has(p.id))).catch(() => undefined);
    }
  }

  private requireMarketplace(marketplaces: MarketplaceRecord[], id: string): string {
    if (!marketplaces.some((m) => m.id === id)) throw new UserError('Marketplace bulunamadı.');
    return this.marketplaceDir(id);
  }

  private async requireTarget(host: HostRef): Promise<PluginHostTarget> {
    if (host.type !== 'local') {
      throw new UserError('Eklentiler yalnızca bu bilgisayara (yerel host) kurulabilir.');
    }
    const target = await this.deps.resolveHost(host);
    if (!target.success) throw new UserError(target.error);
    return target.data;
  }

  private async buildPlan(input: {
    host: HostRef;
    marketplaceId: string;
    plugin: string;
  }): Promise<{ plan: PluginPlan; target: PluginHostTarget }> {
    const target = await this.requireTarget(input.host);
    if (!PLUGIN_NAME.test(input.plugin)) throw new UserError('Geçersiz eklenti adı.');
    const state = await this.deps.store.read();
    const dir = this.requireMarketplace(state.marketplaces, input.marketplaceId);
    const manifest = await readMarketplaceManifest(dir);
    const entry = manifest.plugins.find((p) => p.name === input.plugin);
    if (!entry) throw new UserError('Eklenti marketplace içinde bulunamadı.');
    const pluginRoot = await this.resolvePluginRoot(dir, entry.source);
    const pluginEntry: PluginEntry = {
      name: entry.name,
      displayName: entry.displayName,
      description: entry.description,
      version: entry.version,
      category: entry.category,
      extras: entry.extras,
    };
    const plan = await readPluginPlan({
      marketplaceId: input.marketplaceId,
      pluginRoot,
      entry: pluginEntry,
    });
    return { plan, target };
  }

  private async findConflicts(
    plan: PluginPlan,
    target: PluginHostTarget,
    input: { host: HostRef; marketplaceId: string; plugin: string }
  ): Promise<string[]> {
    const conflicts: string[] = [];
    const state = await this.deps.store.read();
    if (
      state.installs.some(
        (i) =>
          i.marketplaceId === input.marketplaceId &&
          i.plugin === input.plugin &&
          i.hostKey === hostKey(input.host)
      )
    ) {
      conflicts.push('Eklenti zaten kurulu');
    }
    const skills = new Set((await target.listSkills()).map((s) => s.installId));
    for (const skill of plan.skills)
      if (skills.has(skill.installId)) conflicts.push(`Skill: ${skill.installId}`);
    const servers = new Set((await target.listMcpServers()).map((s) => s.name));
    for (const server of plan.mcpServers)
      if (servers.has(server.name)) conflicts.push(`MCP: ${server.name}`);
    const prompts = new Set((await this.deps.prompts.get()).map((p) => p.id));
    for (const command of plan.commands)
      if (prompts.has(command.promptId)) conflicts.push(`Komut: ${command.name}`);
    for (const rule of plan.rules)
      if (prompts.has(rule.promptId)) conflicts.push(`Kural: ${rule.name}`);
    return conflicts;
  }

  /** Tüm işlemler sıraya girer: eşzamanlı kurulumlar çakışma denetimini atlatamaz. */
  private async guard<T>(work: () => Promise<T>): Promise<Result<T, string>> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    try {
      return ok(await run);
    } catch (error) {
      if (error instanceof UserError || error instanceof PluginPathError) return err(error.message);
      return err(error instanceof Error ? error.message : String(error));
    }
  }
}

class UserError extends Error {}

export function hostKey(host: HostRef): string {
  return `${host.type}:${host.id}`;
}

function toSummary(record: InstallRecord): InstalledPluginSummary {
  return {
    marketplaceId: record.marketplaceId,
    plugin: record.plugin,
    hostKey: record.hostKey,
    installedAt: record.installedAt,
    skills: record.skills.map((s) => s.id),
    mcpServers: record.mcpServers.map((s) => s.id),
    prompts: record.prompts.map((p) => p.id),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractPolicy(policy: unknown): string | undefined {
  const direct = nonEmptyString(policy);
  if (direct) return direct;
  if (policy && typeof policy === 'object' && !Array.isArray(policy)) {
    const rec = policy as Record<string, unknown>;
    const parts = [nonEmptyString(rec.installation), nonEmptyString(rec.authentication)].filter(
      (part): part is string => Boolean(part)
    );
    if (parts.length > 0) return parts.join(' / ');
    return nonEmptyString(rec.type) ?? nonEmptyString(rec.mode);
  }
  return undefined;
}

function normalizeMarketplacePlugin(raw: RawMarketplacePlugin): NormalizedMarketplacePlugin {
  const {
    name,
    source,
    displayName: rawDisplayName,
    description: rawDescription,
    version,
    category,
    policy: rawPolicy,
    ...rest
  } = raw;
  const iface = raw.interface;
  const displayName = nonEmptyString(iface?.displayName) ?? nonEmptyString(rawDisplayName);
  const description =
    nonEmptyString(rawDescription) ??
    nonEmptyString(iface?.shortDescription) ??
    nonEmptyString(iface?.longDescription);
  return {
    name,
    source,
    displayName,
    description,
    version: nonEmptyString(version),
    category: nonEmptyString(category),
    policy: extractPolicy(rawPolicy),
    extras: rest,
  };
}

async function readSingleMarketplaceManifest(
  dir: string,
  relPath: string
): Promise<z.infer<typeof marketplaceManifestSchema> | null> {
  const text = await readFileInside(dir, relPath, 1_000_000);
  if (text === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UserError(`${relPath} okunamadı (bozuk JSON).`);
  }
  const parsed = marketplaceManifestSchema.safeParse(json);
  if (!parsed.success) throw new UserError(`${relPath} geçersiz.`);
  return parsed.data;
}

async function readMarketplaceManifest(dir: string): Promise<NormalizedMarketplaceManifest> {
  const claude = await readSingleMarketplaceManifest(dir, CLAUDE_MARKETPLACE_PATH);
  const agents = await readSingleMarketplaceManifest(dir, AGENTS_MARKETPLACE_PATH);

  if (!claude && !agents) {
    throw new UserError(
      `Depoda ${CLAUDE_MARKETPLACE_PATH} veya ${AGENTS_MARKETPLACE_PATH} bulunamadı.`
    );
  }

  const byName = new Map<string, NormalizedMarketplacePlugin>();
  for (const entry of claude?.plugins ?? []) {
    byName.set(entry.name, normalizeMarketplacePlugin(entry));
  }

  for (const rawAgents of agents?.plugins ?? []) {
    const normalized = normalizeMarketplacePlugin(rawAgents);
    const existing = byName.get(normalized.name);
    if (!existing) {
      byName.set(normalized.name, normalized);
      continue;
    }
    const existingIface =
      existing.extras.interface && typeof existing.extras.interface === 'object'
        ? (existing.extras.interface as Record<string, unknown>)
        : undefined;
    const agentsIface =
      normalized.extras.interface && typeof normalized.extras.interface === 'object'
        ? (normalized.extras.interface as Record<string, unknown>)
        : undefined;
    byName.set(normalized.name, {
      name: existing.name,
      source: existing.source ?? normalized.source,
      displayName: normalized.displayName ?? existing.displayName,
      description: existing.description ?? normalized.description,
      version: existing.version ?? normalized.version,
      category: normalized.category ?? existing.category,
      policy: normalized.policy ?? existing.policy,
      extras: {
        ...existing.extras,
        ...normalized.extras,
        ...(existingIface || agentsIface
          ? { interface: { ...existingIface, ...agentsIface } }
          : {}),
      },
    });
  }

  const agentsDisplayName =
    agents?.interface && typeof agents.interface === 'object'
      ? nonEmptyString((agents.interface as Record<string, unknown>).displayName)
      : undefined;
  const name = claude?.name ?? agentsDisplayName ?? agents?.name ?? 'marketplace';
  return { name, plugins: [...byName.values()] };
}

function externalCacheKey(url: string, ref?: string): string {
  return sha256(JSON.stringify([url, ref ?? ''])).slice(0, 12);
}

function parsePluginSource(raw: unknown): ParsedPluginSource {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) throw new UserError('Eklenti kaynağı boş olamaz.');
    const rel = trimmed.replace(/^\.\//, '').replace(/\/+$/, '') || '.';
    return { kind: 'local', rel, raw: trimmed };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('Eklenti kaynağı tanımlı değil.');
  }

  const rec = raw as Record<string, unknown>;
  const sourceType = nonEmptyString(rec.source);
  if (!sourceType) throw new UserError('Eklenti kaynak türü belirtilmemiş.');

  if (sourceType === 'local') {
    const pathValue = nonEmptyString(rec.path);
    if (!pathValue) throw new UserError('Yerel eklenti kaynağında "path" alanı eksik.');
    const rel = pathValue.replace(/^\.\//, '').replace(/\/+$/, '') || '.';
    return { kind: 'local', rel, raw: pathValue };
  }

  const ref = nonEmptyString(rec.ref) ?? nonEmptyString(rec.sha);
  if (ref !== undefined && !isValidGitRef(ref)) {
    throw new UserError(`Geçersiz git ref: ${ref}`);
  }

  if (sourceType === 'github') {
    const repo = nonEmptyString(rec.repo);
    if (!repo) throw new UserError('GitHub eklenti kaynağında "repo" alanı eksik.');
    const normalized = normalizeGitSourceUrl(repo);
    if (!normalized.success) throw new UserError(normalized.error);
    return {
      kind: 'github',
      url: normalized.data,
      ref,
      externalRef: ref ? `${repo}@${ref}` : repo,
      cacheKey: externalCacheKey(normalized.data, ref),
    };
  }

  if (sourceType === 'url') {
    const urlValue = nonEmptyString(rec.url);
    if (!urlValue) throw new UserError('URL eklenti kaynağında "url" alanı eksik.');
    if (!/^https:\/\//i.test(urlValue)) {
      throw new UserError("URL eklenti kaynağı https:// ile başlamalıdır.");
    }
    const normalized = normalizeGitSourceUrl(urlValue);
    if (!normalized.success) throw new UserError(normalized.error);
    return {
      kind: 'url',
      url: normalized.data,
      ref,
      externalRef: ref ? `${normalized.data}@${ref}` : normalized.data,
      cacheKey: externalCacheKey(normalized.data, ref),
    };
  }

  if (sourceType === 'git-subdir') {
    const urlValue = nonEmptyString(rec.url);
    if (!urlValue) throw new UserError('git-subdir eklenti kaynağında "url" alanı eksik.');
    const subdirRaw = nonEmptyString(rec.path);
    if (!subdirRaw) throw new UserError('git-subdir eklenti kaynağında "path" alanı eksik.');
    const normalized = normalizeGitSourceUrl(urlValue);
    if (!normalized.success) throw new UserError(normalized.error);
    if (subdirRaw.includes('\0')) throw new PluginPathError('Yol geçersiz karakter içeriyor.');
    if (isAbsolute(subdirRaw)) throw new PluginPathError(`Mutlak yol reddedildi: ${subdirRaw}`);
    const relPath = subdirRaw.replace(/^\.\//, '').replace(/\/+$/, '') || '.';
    if (relPath.split(/[\\/]/).some((segment) => segment === '..')) {
      throw new PluginPathError(`Yol eklenti kökünün dışına çıkıyor: ${subdirRaw}`);
    }
    return {
      kind: 'git-subdir',
      url: normalized.data,
      path: relPath,
      ref,
      externalRef: ref ? `${urlValue}#${relPath}@${ref}` : `${urlValue}#${relPath}`,
      cacheKey: externalCacheKey(normalized.data, ref),
    };
  }

  throw new UserError(`Desteklenmeyen eklenti kaynak türü: ${sourceType}`);
}

function collectExternalCacheKeys(manifest: NormalizedMarketplaceManifest): string[] {
  const keys: string[] = [];
  for (const entry of manifest.plugins) {
    try {
      const parsed = parsePluginSource(entry.source);
      if (parsed.kind !== 'local') keys.push(parsed.cacheKey);
    } catch {
      // Geçersiz kaynak girdisi önbellek temizliğinde atlanır.
    }
  }
  return keys;
}

/** Yerel marketplace girdisinin eklenti dizinini (marketplace kökü içinde) bulur. */
async function locateLocalPlugin(
  marketplaceDir: string,
  parsed: Extract<ParsedPluginSource, { kind: 'local' }>
): Promise<string> {
  const resolved = await resolveInside(marketplaceDir, parsed.rel);
  if (!resolved) throw new UserError(`Eklenti dizini bulunamadı: ${parsed.raw}`);
  if (!(await stat(resolved)).isDirectory()) throw new UserError('Eklenti kaynağı dizin değil.');
  return resolved;
}
