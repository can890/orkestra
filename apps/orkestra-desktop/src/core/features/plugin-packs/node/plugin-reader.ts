import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';
import { isValidSkillName, parseFrontmatter } from '@orkestra/core/primitives/skills/api';
import { z } from 'zod';
import type { PluginPreview, PreviewMcpServer } from '../api/schemas';
import { listDirInside, readFileInside, readTextFileInside, resolveInside } from './safe-path';

const MAX_JSON_BYTES = 1_000_000;
const MAX_SKILL_BYTES = 256_000;
const MAX_COMPANION_FILE_BYTES = 256_000;
const MAX_COMPANION_FILES = 30;
const MAX_COMMAND_BYTES = 64_000;
const MAX_RULE_BYTES = 128_000;
const MAX_SKILLS = 100;
const MAX_COMMANDS = 200;
const MAX_RULES = 50;
const MAX_MCP_SERVERS = 50;
const MAX_HOOK_LINES = 100;

const SKILL_COMPANION_DIRS = ['references', 'scripts', 'assets'] as const;
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.wasm',
  '.exe',
  '.bin',
  '.so',
  '.dylib',
  '.dll',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.wav',
]);

const ENV_PLACEHOLDER_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g;
const MANIFEST_PATHS = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  'plugin.json',
] as const;

export type PlanSkillFile = { path: string; content: string };
export type PlanSkill = {
  installId: string;
  description: string;
  content: string;
  files: PlanSkillFile[];
};
export type PlanCommand = { name: string; promptId: string; title: string; prompt: string };
export type PlanRule = {
  name: string;
  relativePath: string;
  promptId: string;
  title: string;
  content: string;
};
export type PlanMcpServer = PreviewMcpServer & { transport: 'stdio' | 'http' };

export type PluginPlan = {
  preview: Omit<PluginPreview, 'conflicts'>;
  skills: PlanSkill[];
  commands: PlanCommand[];
  rules: PlanRule[];
  mcpServers: PlanMcpServer[];
};

export type PluginEntry = {
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  category?: string;
  /** Marketplace girdisinden gelen bileşen alanları (plugin.json'u tamamlar). */
  extras?: Record<string, unknown>;
};

const pathListSchema = z.union([z.string(), z.array(z.string())]);

const mcpEntrySchema = z
  .object({
    type: z.string().optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sanitizeName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'x';
}

export function mcpFingerprint(server: {
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  cwd?: string;
}): string {
  const sorted = (record?: Record<string, string>) =>
    record
      ? Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
      : null;
  return sha256(
    JSON.stringify([
      server.transport,
      server.command ?? null,
      server.args ?? null,
      server.url ?? null,
      sorted(server.env),
      sorted(server.headers),
      server.cwd ?? null,
    ])
  );
}

export function formatCommandLine(command: string, args: readonly string[] = []): string {
  const quote = (part: string) =>
    /^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : JSON.stringify(part);
  return [command, ...args].map(quote).join(' ');
}

export function extractEnvPlaceholders(
  ...records: (Record<string, string> | string | undefined)[]
): string[] | undefined {
  const found = new Set<string>();
  const scan = (value: string) => {
    for (const match of value.matchAll(ENV_PLACEHOLDER_PATTERN)) {
      found.add(match[0]);
    }
  };
  for (const item of records) {
    if (!item) continue;
    if (typeof item === 'string') {
      scan(item);
      continue;
    }
    for (const value of Object.values(item)) {
      scan(value);
    }
  }
  return found.size > 0 ? [...found].sort((a, b) => a.localeCompare(b)) : undefined;
}

async function readJson(root: string, rel: string): Promise<unknown | null> {
  const text = await readFileInside(root, rel, MAX_JSON_BYTES);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`JSON okunamadı: ${rel}`);
  }
}

function toRelativeList(value: unknown): string[] {
  const parsed = pathListSchema.safeParse(value);
  if (!parsed.success) return [];
  return (Array.isArray(parsed.data) ? parsed.data : [parsed.data]).map((entry) =>
    entry.replace(/^\.\//, '').replace(/\/+$/, '')
  );
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length > 0 ? unique(items) : undefined;
}

type MergedManifest = {
  displayName?: string;
  description?: string;
  version?: string;
  category?: string;
  suggestedPrompts?: string[];
  skillPaths: string[];
  commandPaths: string[];
  rulePaths: string[];
  agentPaths: string[];
  hooks?: unknown;
  mcpInlineSources: unknown[];
};

async function readMergedManifests(root: string, entry: PluginEntry): Promise<MergedManifest> {
  const manifests: Record<string, unknown>[] = [];
  for (const relPath of MANIFEST_PATHS) {
    const raw = await readJson(root, relPath);
    const rec = asRecord(raw);
    if (rec) manifests.push(rec);
  }
  if (entry.extras) manifests.push(entry.extras);

  let displayName: string | undefined;
  let description: string | undefined;
  let version: string | undefined;
  let category: string | undefined;
  const suggestedPrompts: string[] = [];
  const skillPaths: string[] = [];
  const commandPaths: string[] = [];
  const rulePaths: string[] = [];
  const agentPaths: string[] = [];
  let hooks: unknown;
  const mcpInlineSources: unknown[] = [];

  for (const manifest of manifests) {
    const iface = asRecord(manifest.interface);
    displayName ??= nonEmptyString(manifest.displayName) ?? nonEmptyString(iface?.displayName);
    description ??=
      nonEmptyString(manifest.description) ??
      nonEmptyString(iface?.shortDescription) ??
      nonEmptyString(iface?.longDescription);
    version ??= nonEmptyString(manifest.version);
    category ??= nonEmptyString(manifest.category);

    const defaultPromptText = nonEmptyString(iface?.defaultPrompt);
    const prompts =
      stringList(manifest.suggestedPrompts) ??
      stringList(iface?.defaultPrompt) ??
      stringList(iface?.suggestedPrompts) ??
      (defaultPromptText ? [defaultPromptText] : undefined);
    if (prompts) suggestedPrompts.push(...prompts);

    skillPaths.push(...toRelativeList(manifest.skills));
    commandPaths.push(...toRelativeList(manifest.commands));
    rulePaths.push(...toRelativeList(manifest.rules));
    agentPaths.push(...toRelativeList(manifest.agents));

    if (hooks === undefined && manifest.hooks !== undefined) hooks = manifest.hooks;
    if (manifest.mcpServers !== undefined) mcpInlineSources.push(manifest.mcpServers);
  }

  return {
    displayName: displayName ?? entry.displayName,
    description: description ?? entry.description,
    version: version ?? entry.version,
    category: category ?? entry.category,
    suggestedPrompts: suggestedPrompts.length > 0 ? unique(suggestedPrompts) : undefined,
    skillPaths: unique(skillPaths),
    commandPaths: unique(commandPaths),
    rulePaths: unique(rulePaths),
    agentPaths: unique(agentPaths),
    hooks,
    mcpInlineSources,
  };
}

/** Eklenti kökünü okuyup kurulacakları çıkarır. Hiçbir şey çalıştırılmaz ve yazılmaz. */
export async function readPluginPlan(input: {
  marketplaceId: string;
  pluginRoot: string;
  entry: PluginEntry;
}): Promise<PluginPlan> {
  const { pluginRoot, entry, marketplaceId } = input;
  const unsupported: PluginPreview['unsupported'] = [];

  const merged = await readMergedManifests(pluginRoot, entry);
  const rootReal = (await resolveInside(pluginRoot, '.')) ?? pluginRoot;

  const skills = await readSkills(pluginRoot, merged.skillPaths, unsupported);
  const commands = await readCommands(
    pluginRoot,
    entry.name,
    merged.commandPaths,
    marketplaceId,
    unsupported
  );
  const rules = await readRules(
    pluginRoot,
    entry.name,
    merged.rulePaths,
    marketplaceId,
    unsupported
  );
  await listAgents(pluginRoot, merged.agentPaths, unsupported);
  await listHooks(pluginRoot, merged.hooks, unsupported);
  const mcpServers = await readMcp(
    pluginRoot,
    rootReal,
    entry.name,
    merged.mcpInlineSources,
    unsupported
  );

  const preview: Omit<PluginPreview, 'conflicts'> = {
    marketplaceId,
    plugin: entry.name,
    displayName: merged.displayName,
    version: merged.version,
    description: merged.description,
    category: merged.category,
    suggestedPrompts: merged.suggestedPrompts,
    skills: skills.map((skill) => ({
      installId: skill.installId,
      description: skill.description,
      bytes:
        Buffer.byteLength(skill.content) +
        skill.files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0),
      companionFileCount: skill.files.length,
      companionFiles: skill.files.length > 0 ? skill.files.map((file) => file.path) : undefined,
    })),
    commands: commands.map((command) => ({
      name: command.name,
      promptId: command.promptId,
      bytes: Buffer.byteLength(command.prompt),
    })),
    rules: rules.map((rule) => ({
      name: rule.name,
      relativePath: rule.relativePath,
      content: rule.content,
    })),
    mcpServers,
    unsupported,
    digest: sha256(
      JSON.stringify({ marketplaceId, plugin: entry.name, skills, commands, rules, mcpServers })
    ),
  };
  return { preview, skills, commands, rules, mcpServers };
}

async function readSkillCompanionFiles(root: string, skillDir: string): Promise<PlanSkillFile[]> {
  const files: PlanSkillFile[] = [];
  const prefix = skillDir === '.' ? '' : `${skillDir}/`;

  const walk = async (relDir: string): Promise<void> => {
    if (files.length >= MAX_COMPANION_FILES) return;
    const entries = await listDirInside(root, relDir);
    for (const item of entries ?? []) {
      if (files.length >= MAX_COMPANION_FILES) return;
      if (item.isDir) {
        await walk(item.rel);
        continue;
      }
      if (!item.isFile) continue;
      if (BINARY_EXTENSIONS.has(extname(item.name).toLowerCase())) continue;
      const content = await readTextFileInside(root, item.rel, MAX_COMPANION_FILE_BYTES);
      if (content === null) continue;
      const relToSkill = prefix && item.rel.startsWith(prefix) ? item.rel.slice(prefix.length) : item.rel;
      if (!relToSkill || relToSkill === 'SKILL.md') continue;
      files.push({ path: relToSkill, content });
    }
  };

  if (skillDir === '.') {
    for (const subDir of SKILL_COMPANION_DIRS) {
      await walk(subDir);
    }
  } else {
    await walk(skillDir);
  }

  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function readSkills(
  root: string,
  extraPaths: string[],
  unsupported: PluginPreview['unsupported']
): Promise<PlanSkill[]> {
  const dirs: string[] = [];
  for (const base of unique(['skills', ...extraPaths])) {
    const target = base || '.';
    const skillMdRel = target === '.' ? 'SKILL.md' : `${target}/SKILL.md`;
    if (await resolveInside(root, skillMdRel)) {
      dirs.push(target);
      continue;
    }
    const entries = await listDirInside(root, target);
    for (const item of entries ?? []) if (item.isDir) dirs.push(item.rel);
  }

  const out: PlanSkill[] = [];
  const seen = new Set<string>();
  for (const dir of unique(dirs)) {
    if (out.length >= MAX_SKILLS) {
      unsupported.push({
        kind: 'skill',
        label: dir,
        detail: `En fazla ${MAX_SKILLS} skill okunur.`,
      });
      continue;
    }
    const skillMdRel = dir === '.' ? 'SKILL.md' : `${dir}/SKILL.md`;
    const content = await readFileInside(root, skillMdRel, MAX_SKILL_BYTES);
    if (content === null) continue;
    const { frontmatter } = parseFrontmatter(content);
    const candidates = [frontmatter.name, basename(dir)].filter(Boolean);
    const installId = candidates.find((name) => isValidSkillName(name));
    if (!installId) {
      unsupported.push({ kind: 'skill', label: dir, detail: 'Geçerli bir skill adı yok.' });
      continue;
    }
    if (seen.has(installId)) {
      unsupported.push({ kind: 'skill', label: dir, detail: `"${installId}" adı tekrar ediyor.` });
      continue;
    }
    seen.add(installId);
    const files = await readSkillCompanionFiles(root, dir);
    out.push({ installId, description: frontmatter.description, content, files });
  }
  return out.sort((a, b) => a.installId.localeCompare(b.installId));
}

async function readCommands(
  root: string,
  plugin: string,
  extraPaths: string[],
  marketplaceId: string,
  unsupported: PluginPreview['unsupported']
): Promise<PlanCommand[]> {
  const files: string[] = [];
  for (const base of unique(['commands', ...extraPaths])) {
    if (base.endsWith('.md')) {
      files.push(base);
      continue;
    }
    const entries = await listDirInside(root, base);
    for (const item of entries ?? [])
      if (item.isFile && item.name.endsWith('.md')) files.push(item.rel);
  }

  const out: PlanCommand[] = [];
  const seen = new Set<string>();
  for (const file of unique(files)) {
    const name = basename(file, '.md');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || seen.has(name)) {
      unsupported.push({
        kind: 'command',
        label: file,
        detail: 'Komut adı geçersiz ya da tekrar ediyor.',
      });
      continue;
    }
    if (out.length >= MAX_COMMANDS) {
      unsupported.push({
        kind: 'command',
        label: file,
        detail: `En fazla ${MAX_COMMANDS} komut okunur.`,
      });
      continue;
    }
    const content = await readFileInside(root, file, MAX_COMMAND_BYTES);
    if (content === null) continue;
    const prompt = parseFrontmatter(content).body.trim();
    if (!prompt) {
      unsupported.push({ kind: 'command', label: file, detail: 'Komut gövdesi boş.' });
      continue;
    }
    seen.add(name);
    out.push({
      name,
      promptId: `plugin-pack:${marketplaceId}:${plugin}:${name}`,
      title: `${plugin}:${name}`,
      prompt,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function readRules(
  root: string,
  plugin: string,
  extraPaths: string[],
  marketplaceId: string,
  unsupported: PluginPreview['unsupported']
): Promise<PlanRule[]> {
  const files: string[] = [];
  const collectMarkdown = async (dirRel: string): Promise<void> => {
    const entries = await listDirInside(root, dirRel);
    for (const item of entries ?? []) {
      if (item.isDir) {
        await collectMarkdown(item.rel);
      } else if (item.isFile && item.name.endsWith('.md')) {
        files.push(item.rel);
      }
    }
  };

  for (const base of unique(['rules', ...extraPaths])) {
    if (base.endsWith('.md')) {
      files.push(base);
      continue;
    }
    await collectMarkdown(base);
  }

  const out: PlanRule[] = [];
  const seen = new Set<string>();
  for (const file of unique(files)) {
    const name = basename(file, '.md');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || seen.has(name)) {
      unsupported.push({
        kind: 'rule',
        label: file,
        detail: 'Kural adı geçersiz ya da tekrar ediyor.',
      });
      continue;
    }
    if (out.length >= MAX_RULES) {
      unsupported.push({
        kind: 'rule',
        label: file,
        detail: `En fazla ${MAX_RULES} kural okunur.`,
      });
      continue;
    }
    const content = await readFileInside(root, file, MAX_RULE_BYTES);
    if (content === null) continue;
    const trimmed = content.trim();
    if (!trimmed) {
      unsupported.push({ kind: 'rule', label: file, detail: 'Kural içeriği boş.' });
      continue;
    }
    seen.add(name);
    out.push({
      name,
      relativePath: file,
      promptId: `plugin-pack-rule:${marketplaceId}:${plugin}:${name}`,
      title: `${plugin}:rule:${name}`,
      content: trimmed,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function listAgents(
  root: string,
  extraPaths: string[],
  unsupported: PluginPreview['unsupported']
): Promise<void> {
  for (const base of unique(['agents', ...extraPaths])) {
    const entries = await listDirInside(root, base);
    for (const item of entries ?? []) {
      if (item.isFile && item.name.endsWith('.md')) {
        unsupported.push({
          kind: 'agent',
          label: basename(item.name, '.md'),
          detail: 'Alt ajan tanımları desteklenmiyor; kaydedilmez.',
        });
      }
    }
  }
}

async function listHooks(
  root: string,
  inline: unknown,
  unsupported: PluginPreview['unsupported']
): Promise<void> {
  let config: unknown = null;
  if (inline && typeof inline === 'object' && !Array.isArray(inline)) config = inline;
  else if (typeof inline === 'string') config = await readJson(root, inline.replace(/^\.\//, ''));
  else config = await readJson(root, 'hooks/hooks.json');
  if (!config || typeof config !== 'object') return;

  const events = (config as { hooks?: unknown }).hooks ?? config;
  if (!events || typeof events !== 'object') return;
  let lines = 0;
  for (const [event, matchers] of Object.entries(events as Record<string, unknown>)) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers) {
      const hooks = (matcher as { hooks?: unknown })?.hooks;
      if (!Array.isArray(hooks)) continue;
      for (const hook of hooks) {
        if (lines >= MAX_HOOK_LINES) return;
        lines++;
        const command =
          typeof (hook as { command?: unknown })?.command === 'string'
            ? (hook as { command: string }).command
            : undefined;
        unsupported.push({
          kind: 'hook',
          label: event,
          detail: `${command ?? 'komut yok'} (çalıştırılmaz, desteklenmiyor)`,
        });
      }
    }
  }
}

function isSupportedHttpMcpType(type: string | undefined): boolean {
  if (type === undefined) return true;
  const normalized = type.trim().toLowerCase();
  return normalized === 'http' || normalized === 'streamable-http' || normalized === 'streamablehttp';
}

async function readMcp(
  root: string,
  rootReal: string,
  plugin: string,
  inlineSources: unknown[],
  unsupported: PluginPreview['unsupported']
): Promise<PlanMcpServer[]> {
  const sources: unknown[] = [];
  const seenFiles = new Set<string>();
  const loadMcpFile = async (rel: string): Promise<void> => {
    const normalized = rel.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!normalized || seenFiles.has(normalized)) return;
    seenFiles.add(normalized);
    const data = await readJson(root, normalized);
    if (data) sources.push(data);
  };

  await loadMcpFile('.mcp.json');
  await loadMcpFile('mcp.json');

  for (const inline of inlineSources) {
    if (typeof inline === 'string') {
      await loadMcpFile(inline);
    } else if (Array.isArray(inline)) {
      for (const item of inline) {
        if (typeof item === 'string') await loadMcpFile(item);
        else if (item && typeof item === 'object') sources.push(item);
      }
    } else if (inline && typeof inline === 'object') {
      sources.push(inline);
    }
  }

  const substitute = (value: string) =>
    value.split('${CLAUDE_PLUGIN_ROOT}').join(rootReal).split('${PLUGIN_ROOT}').join(rootReal);
  const out: PlanMcpServer[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const map =
      source && typeof source === 'object' && 'mcpServers' in source
        ? (source as { mcpServers: unknown }).mcpServers
        : source;
    if (!map || typeof map !== 'object') continue;
    for (const [sourceName, raw] of Object.entries(map as Record<string, unknown>)) {
      const parsed = mcpEntrySchema.safeParse(raw);
      if (!parsed.success) {
        unsupported.push({ kind: 'mcp', label: sourceName, detail: 'Sunucu tanımı geçersiz.' });
        continue;
      }
      const name = `${sanitizeName(plugin)}-${sanitizeName(sourceName)}`.slice(0, 64);
      // Aynı eklenti içinde .mcp.json ve mcp.json gibi birden fazla manifest aynı sunucuyu
      // tanımlayabilir; ilk geçerli tanımı koruyup tekrarları sessizce atla.
      if (seen.has(name)) continue;
      if (out.length >= MAX_MCP_SERVERS) {
        unsupported.push({
          kind: 'mcp',
          label: sourceName,
          detail: `En fazla ${MAX_MCP_SERVERS} MCP sunucusu desteklenir.`,
        });
        continue;
      }
      const entryValue = parsed.data;
      const mapRecord = (record?: Record<string, string>) =>
        record
          ? Object.fromEntries(Object.entries(record).map(([key, val]) => [key, substitute(val)]))
          : undefined;

      if (entryValue.command) {
        const command = substitute(entryValue.command);
        const args = entryValue.args?.map(substitute);
        const env = mapRecord(entryValue.env);
        const envPlaceholders = extractEnvPlaceholders(env);
        seen.add(name);
        out.push({
          name,
          sourceName,
          transport: 'stdio',
          commandLine: formatCommandLine(command, args),
          command,
          args,
          env,
          envPlaceholders,
          cwd: entryValue.cwd ? substitute(entryValue.cwd) : undefined,
        });
      } else if (entryValue.url && isSupportedHttpMcpType(entryValue.type)) {
        const url = substitute(entryValue.url);
        if (!/^https?:\/\//i.test(url)) {
          unsupported.push({ kind: 'mcp', label: sourceName, detail: 'URL http(s) değil.' });
          continue;
        }
        const headers = mapRecord(entryValue.headers);
        const env = mapRecord(entryValue.env);
        const envPlaceholders = extractEnvPlaceholders(headers, env, url);
        seen.add(name);
        out.push({
          name,
          sourceName,
          transport: 'http',
          commandLine: url,
          url,
          env,
          headers,
          envPlaceholders,
        });
      } else {
        unsupported.push({
          kind: 'mcp',
          label: sourceName,
          detail: `Taşıma türü desteklenmiyor${entryValue.type ? ` (${entryValue.type})` : ''}.`,
        });
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
