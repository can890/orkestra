import { createHash, randomUUID } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import path from 'node:path';
import { err, ok, type Result } from '@orkestra/shared';
import {
  DEFAULT_SKILL_AGENT_TARGETS,
  SKILL_AGENT_TARGETS,
  generateSkillMd,
  getAgentTargetDescriptor,
  inferSkillGroup,
  isSafeCompanionFilePath,
  isValidSkillName,
  parseFrontmatter,
  type CatalogSkill,
  type SkillAgentTarget,
  type SkillCompanionFile,
  type SkillGroup,
  type SkillInstallPayload,
  type SkillScope,
  type SkillSource,
} from '#primitives/skills/api';
import type { AgentConfigSkillsError } from '#runtimes/agent-config/api';
import type { AgentConfigSkillsModel } from '#runtimes/agent-config/node/state/live-models';
import { publishLiveModelState } from '#runtimes/agent-config/node/state/live-models';
import type { PluginFs } from '#services/agent-plugins/api/plugins';
import type { AgentConfigRuntimeDeps } from './types';

const SKILLS_ROOT = '.agentskills';
const ORKESTRA_META = `${SKILLS_ROOT}/.orkestra`;
const SKILLSH_INSTALLS_PATH = `${ORKESTRA_META}/skillssh-installs.json`;
const PROJECT_META_REL_PATH = '.agents/.orkestra-skills-meta.json';
const MAX_COMPANION_SCAN_DEPTH = 8;

export type RemoveSkillInput =
  | string
  | {
      name: string;
      scope?: SkillScope;
      projectPath?: string;
      agents?: SkillAgentTarget[];
    };

export interface SyncSkillAgentsInput {
  name: string;
  agents: SkillAgentTarget[];
  scope?: SkillScope;
  projectPath?: string;
}

export interface CreateSkillInput {
  name: string;
  description: string;
  content?: string;
  agents?: SkillAgentTarget[];
  scope?: SkillScope;
  projectPath?: string;
}

export interface BatchSkillInstallResult {
  skills: CatalogSkill[];
  installedCount: number;
  failed: Array<{ id: string; message: string }>;
}

type SkillInstallRecord = {
  source?: SkillSource;
  sourceRef?: string;
  catalogSkillId?: string;
  skillShPath?: string;
  repo?: string;
  repoPath?: string;
  category?: string;
  group?: SkillGroup;
  version?: string;
  publisher?: string;
  entrypoint?: string;
  contentHash?: string;
  agents?: SkillAgentTarget[];
  companionFilePaths?: string[];
  installedAt?: string;
  updatedAt?: string;
};

type ProjectFsHelper = {
  readonly root: string;
  read(relPath: string): Promise<string | null>;
  write(relPath: string, content: string): Promise<void>;
  delete(relPath: string): Promise<void>;
  exists(relPath: string): Promise<boolean>;
  listDirNames(relPath: string): Promise<string[]>;
  listCompanionFiles(skillDirRelPath: string): Promise<string[]>;
};

export class AgentSkillsManager {
  private list: CatalogSkill[] = [];

  constructor(
    private readonly deps: AgentConfigRuntimeDeps,
    private readonly model: AgentConfigSkillsModel
  ) {}

  async initialize(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<CatalogSkill[]> {
    const installed = await getInstalledSkills(this.deps.agentHost.fs, this.deps.agentHost.homeDir);
    this.publish(installed);
    return installed;
  }

  async installSkill(
    payload: SkillInstallPayload
  ): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    const installId = payload.installId ?? payload.id;
    if (!isValidSkillName(installId)) {
      return err({ type: 'invalid-state', message: `Invalid skill name: "${installId}"` });
    }

    const companionFiles = payload.files ?? [];
    for (const file of companionFiles) {
      if (!isSafeCompanionFilePath(file.path)) {
        return err({
          type: 'invalid-state',
          message: `Unsafe companion file path: "${file.path}"`,
        });
      }
    }

    const targetAgents = resolveInstallAgents(payload.agents);
    const contentHash =
      payload.contentHash ?? computeSkillContentHash(payload.skillMdContent, companionFiles);
    const parsed = parseFrontmatter(payload.skillMdContent);
    const fmMeta = parsed.frontmatter.metadata;
    const category = payload.category ?? fmMeta?.category;
    const group =
      payload.group ??
      inferSkillGroup(parsed.frontmatter.name || installId, category, payload.repoPath);
    const version = payload.version ?? fmMeta?.version;
    const publisher = payload.publisher ?? fmMeta?.publisher;
    const companionFilePaths = companionFiles
      .map((file) => normalizeCompanionRelPath(file.path))
      .sort();
    const now = new Date().toISOString();

    if (payload.scope === 'project') {
      if (!payload.projectPath || !payload.projectPath.trim()) {
        return err({
          type: 'invalid-state',
          message: 'Project path is required for project-scoped skill installation',
        });
      }
      try {
        const projectFs = createProjectFs(payload.projectPath);
        const targetDirs = getUniqueProjectDirsForAgents(targetAgents);
        for (const dir of targetDirs) {
          await projectFs.write(`${dir}/${installId}/SKILL.md`, payload.skillMdContent);
          for (const file of companionFiles) {
            const rel = normalizeCompanionRelPath(file.path);
            await projectFs.write(`${dir}/${installId}/${rel}`, file.content);
          }
        }

        const installs = await readProjectProvenance(projectFs);
        const existing = installs[installId];
        installs[installId] = buildInstallRecord({
          payload,
          existing,
          category,
          group,
          version,
          publisher,
          contentHash,
          agents: targetAgents,
          companionFilePaths,
          now,
        });
        await writeProjectProvenance(projectFs, installs);

        return ok(await listProjectSkillsFromFs(projectFs));
      } catch (error) {
        return err(toIoError(error));
      }
    }

    try {
      const targetDirs = new Set<string>([SKILLS_ROOT, ...getUniqueGlobalDirsForAgents(targetAgents)]);
      for (const dir of targetDirs) {
        await this.deps.agentHost.fs.write(`${dir}/${installId}/SKILL.md`, payload.skillMdContent);
        for (const file of companionFiles) {
          const rel = normalizeCompanionRelPath(file.path);
          await this.deps.agentHost.fs.write(`${dir}/${installId}/${rel}`, file.content);
        }
      }

      const installs = await readGlobalProvenance(this.deps.agentHost.fs);
      const existing = installs[installId];
      installs[installId] = buildInstallRecord({
        payload,
        existing,
        category,
        group,
        version,
        publisher,
        contentHash,
        agents: targetAgents,
        companionFilePaths,
        now,
      });
      await writeGlobalProvenance(this.deps.agentHost.fs, installs);

      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async installSkillsBatch(
    skills: SkillInstallPayload[]
  ): Promise<Result<BatchSkillInstallResult, AgentConfigSkillsError>> {
    let installedCount = 0;
    const failed: Array<{ id: string; message: string }> = [];
    let lastSkills: CatalogSkill[] | null = null;

    for (const skill of skills) {
      const result = await this.installSkill(skill);
      if (result.success) {
        installedCount += 1;
        lastSkills = result.data;
      } else {
        failed.push({
          id: skill.installId ?? skill.id,
          message: result.error.message,
        });
      }
    }

    if (lastSkills !== null) {
      return ok({ skills: lastSkills, installedCount, failed });
    }

    try {
      const firstProject = skills.find((s) => s.scope === 'project' && s.projectPath)?.projectPath;
      const allSameProject =
        Boolean(firstProject) &&
        skills.length > 0 &&
        skills.every((s) => s.scope === 'project' && s.projectPath === firstProject);
      if (allSameProject && firstProject) {
        const listed = await this.listProjectSkills(firstProject);
        if (!listed.success) return listed;
        return ok({ skills: listed.data, installedCount, failed });
      }
      return ok({ skills: await this.refresh(), installedCount, failed });
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async listProjectSkills(
    projectPath: string
  ): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    if (!projectPath || !projectPath.trim()) {
      return err({ type: 'invalid-state', message: 'Project path is required' });
    }
    try {
      const projectFs = createProjectFs(projectPath);
      return ok(await listProjectSkillsFromFs(projectFs));
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async syncSkillAgents(
    input: SyncSkillAgentsInput
  ): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    if (!isValidSkillName(input.name)) {
      return err({ type: 'invalid-state', message: `Invalid skill name: "${input.name}"` });
    }
    const desiredAgents = dedupeAgents(input.agents);
    const now = new Date().toISOString();

    if (input.scope === 'project') {
      if (!input.projectPath || !input.projectPath.trim()) {
        return err({
          type: 'invalid-state',
          message: 'Project path is required for project-scoped skill sync',
        });
      }
      try {
        const projectFs = createProjectFs(input.projectPath);
        const allProjectDirs = getAllProjectSkillDirs();
        const source = await readProjectSkillBundle(projectFs, allProjectDirs, input.name);
        if (!source) {
          return err({
            type: 'invalid-state',
            message: `Skill "${input.name}" was not found in project`,
          });
        }

        const desiredDirs = new Set(getUniqueProjectDirsForAgents(desiredAgents));
        for (const dir of allProjectDirs) {
          if (desiredDirs.has(dir)) {
            await projectFs.write(`${dir}/${input.name}/SKILL.md`, source.skillMdContent);
            for (const file of source.files) {
              await projectFs.write(`${dir}/${input.name}/${file.path}`, file.content);
            }
          } else {
            await projectFs.delete(`${dir}/${input.name}`);
          }
        }

        const installs = await readProjectProvenance(projectFs);
        if (desiredAgents.length === 0) {
          delete installs[input.name];
        } else {
          const existing = installs[input.name];
          installs[input.name] = {
            ...existing,
            agents: desiredAgents,
            companionFilePaths:
              source.files.length > 0 ? source.files.map((f) => f.path).sort() : undefined,
            contentHash:
              existing?.contentHash ?? computeSkillContentHash(source.skillMdContent, source.files),
            installedAt: existing?.installedAt ?? now,
            updatedAt: now,
          };
        }
        await writeProjectProvenance(projectFs, installs);

        return ok(await listProjectSkillsFromFs(projectFs));
      } catch (error) {
        return err(toIoError(error));
      }
    }

    try {
      const fs = this.deps.agentHost.fs;
      const allGlobalAgentDirs = getAllGlobalAgentDirs();
      const source = await readGlobalSkillBundle(
        fs,
        [SKILLS_ROOT, ...allGlobalAgentDirs],
        input.name
      );
      if (!source) {
        return err({ type: 'invalid-state', message: `Skill "${input.name}" was not found` });
      }

      const desiredDirs = new Set(getUniqueGlobalDirsForAgents(desiredAgents));
      for (const dir of allGlobalAgentDirs) {
        if (desiredDirs.has(dir)) {
          await fs.write(`${dir}/${input.name}/SKILL.md`, source.skillMdContent);
          for (const file of source.files) {
            await fs.write(`${dir}/${input.name}/${file.path}`, file.content);
          }
        } else {
          await fs.delete(`${dir}/${input.name}`);
        }
      }

      // Ensure canonical .agentskills copy stays present and up to date
      await fs.write(`${SKILLS_ROOT}/${input.name}/SKILL.md`, source.skillMdContent);
      for (const file of source.files) {
        await fs.write(`${SKILLS_ROOT}/${input.name}/${file.path}`, file.content);
      }

      const installs = await readGlobalProvenance(fs);
      const existing = installs[input.name];
      installs[input.name] = {
        ...existing,
        agents: desiredAgents,
        companionFilePaths:
          source.files.length > 0 ? source.files.map((f) => f.path).sort() : undefined,
        contentHash:
          existing?.contentHash ?? computeSkillContentHash(source.skillMdContent, source.files),
        installedAt: existing?.installedAt ?? now,
        updatedAt: now,
      };
      await writeGlobalProvenance(fs, installs);

      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async removeSkill(
    input: RemoveSkillInput
  ): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    const opts = typeof input === 'string' ? { name: input } : input;
    if (!isValidSkillName(opts.name)) {
      return err({ type: 'invalid-state', message: `Invalid skill name: "${opts.name}"` });
    }
    const targetAgents = opts.agents ? dedupeAgents(opts.agents) : [];

    if (opts.scope === 'project') {
      if (!opts.projectPath || !opts.projectPath.trim()) {
        return err({
          type: 'invalid-state',
          message: 'Project path is required for project-scoped skill removal',
        });
      }
      try {
        const projectFs = createProjectFs(opts.projectPath);
        const allProjectDirs = getAllProjectSkillDirs();
        const installs = await readProjectProvenance(projectFs);

        if (targetAgents.length > 0) {
          const currentSkills = await listProjectSkillsFromFs(projectFs);
          const current = currentSkills.find(
            (skill) => skill.installId === opts.name || skill.id === opts.name
          );
          const removeSet = new Set(targetAgents);
          const remainingAgents = (current?.agents ?? []).filter((agent) => !removeSet.has(agent));
          const keepDirs = new Set(getUniqueProjectDirsForAgents(remainingAgents));

          for (const dir of allProjectDirs) {
            if (!keepDirs.has(dir)) {
              await projectFs.delete(`${dir}/${opts.name}`);
            }
          }

          if (remainingAgents.length === 0) {
            delete installs[opts.name];
          } else {
            const existing = installs[opts.name];
            installs[opts.name] = {
              ...existing,
              agents: remainingAgents,
              updatedAt: new Date().toISOString(),
            };
          }
          await writeProjectProvenance(projectFs, installs);
        } else {
          for (const dir of allProjectDirs) {
            await projectFs.delete(`${dir}/${opts.name}`);
          }
          if (installs[opts.name]) {
            delete installs[opts.name];
            await writeProjectProvenance(projectFs, installs);
          }
        }

        return ok(await listProjectSkillsFromFs(projectFs));
      } catch (error) {
        return err(toIoError(error));
      }
    }

    try {
      const fs = this.deps.agentHost.fs;
      const installs = await readGlobalProvenance(fs);

      if (targetAgents.length > 0) {
        const dirsToRemove = getUniqueGlobalDirsForAgents(targetAgents);
        for (const dir of dirsToRemove) {
          await fs.delete(`${dir}/${opts.name}`);
        }

        if (installs[opts.name]) {
          const removeSet = new Set(targetAgents);
          const existingAgents = installs[opts.name]?.agents ?? [];
          const remaining = existingAgents.filter((agent) => !removeSet.has(agent));
          installs[opts.name] = {
            ...installs[opts.name],
            agents: remaining,
            updatedAt: new Date().toISOString(),
          };
          await writeGlobalProvenance(fs, installs);
        }
      } else {
        const allDirs = new Set<string>([SKILLS_ROOT, ...getAllGlobalAgentDirs()]);
        for (const dir of allDirs) {
          await fs.delete(`${dir}/${opts.name}`);
        }
        if (installs[opts.name]) {
          delete installs[opts.name];
          await writeGlobalProvenance(fs, installs);
        }
      }

      return ok(await this.refresh());
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async createSkill(
    input: CreateSkillInput
  ): Promise<Result<CatalogSkill[], AgentConfigSkillsError>> {
    if (!isValidSkillName(input.name)) {
      return err({ type: 'invalid-state', message: `Invalid skill name: "${input.name}"` });
    }
    const targetAgents = resolveInstallAgents(input.agents);

    try {
      if (input.scope === 'project') {
        if (!input.projectPath || !input.projectPath.trim()) {
          return err({
            type: 'invalid-state',
            message: 'Project path is required for project-scoped skill creation',
          });
        }
        const projectFs = createProjectFs(input.projectPath);
        for (const dir of getUniqueProjectDirsForAgents(targetAgents)) {
          if (await projectFs.exists(`${dir}/${input.name}/SKILL.md`)) {
            return err({ type: 'invalid-state', message: `Skill "${input.name}" already exists` });
          }
        }
      } else {
        const checkDirs = new Set<string>([SKILLS_ROOT, ...getUniqueGlobalDirsForAgents(targetAgents)]);
        for (const dir of checkDirs) {
          if (await this.deps.agentHost.fs.exists(`${dir}/${input.name}/SKILL.md`)) {
            return err({ type: 'invalid-state', message: `Skill "${input.name}" already exists` });
          }
        }
      }
    } catch (error) {
      return err(toIoError(error));
    }

    return this.installSkill({
      id: input.name,
      installId: input.name,
      skillMdContent: generateSkillMd(input.name, input.description, input.content),
      source: 'local',
      agents: targetAgents,
      scope: input.scope,
      projectPath: input.projectPath,
    });
  }

  private publish(list: CatalogSkill[]): void {
    const previous = this.list;
    this.list = list;
    publishLiveModelState(this.model.states.list, list, previous);
  }
}

export function computeSkillContentHash(
  skillMdContent: string,
  files: readonly SkillCompanionFile[] = []
): string {
  const hash = createHash('sha256');
  hash.update(skillMdContent, 'utf8');
  if (files.length > 0) {
    const sorted = [...files].sort((a, b) =>
      normalizeCompanionRelPath(a.path).localeCompare(normalizeCompanionRelPath(b.path))
    );
    for (const file of sorted) {
      hash.update('\0', 'utf8');
      hash.update(normalizeCompanionRelPath(file.path), 'utf8');
      hash.update('\0', 'utf8');
      hash.update(file.content, 'utf8');
    }
  }
  return hash.digest('hex');
}

function toIoError(error: unknown): AgentConfigSkillsError {
  return { type: 'io', message: error instanceof Error ? error.message : String(error) };
}

function normalizeCompanionRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/');
}

function dedupeAgents(agents: readonly SkillAgentTarget[]): SkillAgentTarget[] {
  const present = new Set(agents);
  return SKILL_AGENT_TARGETS.map((target) => target.id).filter((id) => present.has(id));
}

function resolveInstallAgents(agents?: readonly SkillAgentTarget[]): SkillAgentTarget[] {
  if (!agents || agents.length === 0) {
    return [...DEFAULT_SKILL_AGENT_TARGETS];
  }
  return dedupeAgents(agents);
}

function getAllGlobalAgentDirs(): string[] {
  const dirs = new Set<string>();
  for (const target of SKILL_AGENT_TARGETS) {
    for (const dir of target.globalDirs) {
      dirs.add(dir);
    }
  }
  return [...dirs];
}

function getUniqueGlobalDirsForAgents(agents: readonly SkillAgentTarget[]): string[] {
  const dirs = new Set<string>();
  for (const agent of agents) {
    for (const dir of getAgentTargetDescriptor(agent).globalDirs) {
      dirs.add(dir);
    }
  }
  return [...dirs];
}

function getAllProjectSkillDirs(): string[] {
  const dirs = new Set<string>();
  for (const target of SKILL_AGENT_TARGETS) {
    for (const dir of target.projectDirs) {
      dirs.add(dir);
    }
  }
  return [...dirs];
}

function getUniqueProjectDirsForAgents(agents: readonly SkillAgentTarget[]): string[] {
  const dirs = new Set<string>();
  for (const agent of agents) {
    for (const dir of getAgentTargetDescriptor(agent).projectDirs) {
      dirs.add(dir);
    }
  }
  return [...dirs];
}

function buildInstallRecord(args: {
  payload: SkillInstallPayload;
  existing?: SkillInstallRecord;
  category?: string;
  group: SkillGroup;
  version?: string;
  publisher?: string;
  contentHash: string;
  agents: SkillAgentTarget[];
  companionFilePaths: string[];
  now: string;
}): SkillInstallRecord {
  const { payload, existing, category, group, version, publisher, contentHash, agents, now } = args;
  const source: SkillSource =
    payload.source ??
    existing?.source ??
    (payload.sourceRef && payload.catalogSkillId ? 'skillssh' : 'local');

  return {
    source,
    sourceRef: payload.sourceRef ?? existing?.sourceRef,
    catalogSkillId: payload.catalogSkillId ?? existing?.catalogSkillId,
    skillShPath: payload.skillShPath ?? existing?.skillShPath,
    repo: payload.repo ?? existing?.repo,
    repoPath: payload.repoPath ?? existing?.repoPath,
    category: category ?? existing?.category,
    group,
    version: version ?? existing?.version,
    publisher: publisher ?? existing?.publisher,
    entrypoint: payload.entrypoint ?? existing?.entrypoint,
    contentHash,
    agents,
    ...(args.companionFilePaths.length > 0 ? { companionFilePaths: args.companionFilePaths } : {}),
    installedAt: existing?.installedAt ?? now,
    updatedAt: now,
  };
}

async function getInstalledSkills(fs: PluginFs, homeDir: string): Promise<CatalogSkill[]> {
  const provenance = await readGlobalProvenance(fs);
  const scanLocations: Array<{ dir: string; agent: SkillAgentTarget | null }> = [
    { dir: SKILLS_ROOT, agent: null },
  ];
  for (const target of SKILL_AGENT_TARGETS) {
    for (const dir of target.globalDirs) {
      scanLocations.push({ dir, agent: target.id });
    }
  }

  const discovered = new Map<
    string,
    { primaryDir: string; content: string; agents: Set<SkillAgentTarget> }
  >();

  for (const location of scanLocations) {
    const entries = await fs.list(location.dir);
    for (const entry of entries) {
      if (!entry || entry.startsWith('.')) continue;
      const content = await fs.read(`${location.dir}/${entry}/SKILL.md`);
      if (content === null) continue;

      const existing = discovered.get(entry);
      if (existing) {
        if (location.agent) existing.agents.add(location.agent);
      } else {
        const agents = new Set<SkillAgentTarget>();
        if (location.agent) agents.add(location.agent);
        discovered.set(entry, {
          primaryDir: location.dir,
          content,
          agents,
        });
      }
    }
  }

  const skills: CatalogSkill[] = [];
  for (const [entry, info] of discovered.entries()) {
    const parsed = parseFrontmatter(info.content);
    const fmMeta = parsed.frontmatter.metadata;
    const record = provenance[entry];
    const source: SkillSource =
      record?.source ?? (record?.sourceRef && record?.catalogSkillId ? 'skillssh' : 'local');
    const category = record?.category ?? fmMeta?.category;
    const repoPath = record?.repoPath;
    const group =
      record?.group ?? inferSkillGroup(parsed.frontmatter.name || entry, category, repoPath);
    const version = record?.version ?? fmMeta?.version;
    const publisher = record?.publisher ?? fmMeta?.publisher;
    const agents = SKILL_AGENT_TARGETS.map((t) => t.id).filter((id) => info.agents.has(id));
    const companionFilePaths = await listPluginFsCompanionFiles(fs, `${info.primaryDir}/${entry}`);
    const contentHash = record?.contentHash ?? computeSkillContentHash(info.content);

    skills.push({
      id: record?.catalogSkillId ?? entry,
      installId: entry,
      displayName: parsed.frontmatter.name || entry,
      description: parsed.frontmatter.description || '',
      source,
      sourceRef: record?.sourceRef,
      catalogSkillId: record?.catalogSkillId,
      skillShPath: record?.skillShPath,
      repo: record?.repo,
      repoPath,
      category,
      group,
      version,
      installedVersion: version,
      publisher,
      entrypoint: record?.entrypoint,
      skillMdContent: info.content,
      frontmatter: parsed.frontmatter,
      installed: true,
      localPath: `${homeDir}/${info.primaryDir}/${entry}`,
      scope: 'global',
      agents,
      ...(companionFilePaths.length > 0 ? { companionFilePaths } : {}),
      contentHash,
      installedAt: record?.installedAt,
      updatedAt: record?.updatedAt,
    });
  }

  skills.sort((a, b) => (a.installId ?? a.id).localeCompare(b.installId ?? b.id));
  return skills;
}

async function listProjectSkillsFromFs(projectFs: ProjectFsHelper): Promise<CatalogSkill[]> {
  const provenance = await readProjectProvenance(projectFs);
  const projectDirs = getAllProjectSkillDirs();
  const discovered = new Map<
    string,
    { primaryDir: string; content: string; foundDirs: Set<string> }
  >();

  for (const dir of projectDirs) {
    const entries = await projectFs.listDirNames(dir);
    for (const entry of entries) {
      if (!entry || entry.startsWith('.')) continue;
      const content = await projectFs.read(`${dir}/${entry}/SKILL.md`);
      if (content === null) continue;

      const existing = discovered.get(entry);
      if (existing) {
        existing.foundDirs.add(dir);
      } else {
        discovered.set(entry, {
          primaryDir: dir,
          content,
          foundDirs: new Set([dir]),
        });
      }
    }
  }

  const skills: CatalogSkill[] = [];
  for (const [entry, info] of discovered.entries()) {
    const parsed = parseFrontmatter(info.content);
    const fmMeta = parsed.frontmatter.metadata;
    const record = provenance[entry];
    const source: SkillSource =
      record?.source ?? (record?.sourceRef && record?.catalogSkillId ? 'skillssh' : 'local');
    const category = record?.category ?? fmMeta?.category;
    const repoPath = record?.repoPath;
    const group =
      record?.group ?? inferSkillGroup(parsed.frontmatter.name || entry, category, repoPath);
    const version = record?.version ?? fmMeta?.version;
    const publisher = record?.publisher ?? fmMeta?.publisher;
    const agents = resolveProjectAgentsFromDirs(info.foundDirs, record?.agents);
    const companionFilePaths = await projectFs.listCompanionFiles(`${info.primaryDir}/${entry}`);
    const contentHash = record?.contentHash ?? computeSkillContentHash(info.content);

    skills.push({
      id: record?.catalogSkillId ?? entry,
      installId: entry,
      displayName: parsed.frontmatter.name || entry,
      description: parsed.frontmatter.description || '',
      source,
      sourceRef: record?.sourceRef,
      catalogSkillId: record?.catalogSkillId,
      skillShPath: record?.skillShPath,
      repo: record?.repo,
      repoPath,
      category,
      group,
      version,
      installedVersion: version,
      publisher,
      entrypoint: record?.entrypoint,
      skillMdContent: info.content,
      frontmatter: parsed.frontmatter,
      installed: true,
      localPath: path.join(projectFs.root, info.primaryDir, entry),
      scope: 'project',
      projectPath: projectFs.root,
      agents,
      ...(companionFilePaths.length > 0 ? { companionFilePaths } : {}),
      contentHash,
      installedAt: record?.installedAt,
      updatedAt: record?.updatedAt,
    });
  }

  skills.sort((a, b) => (a.installId ?? a.id).localeCompare(b.installId ?? b.id));
  return skills;
}

function resolveProjectAgentsFromDirs(
  foundDirs: ReadonlySet<string>,
  recordedAgents?: readonly SkillAgentTarget[]
): SkillAgentTarget[] {
  const dirToTargets = new Map<string, SkillAgentTarget[]>();
  for (const target of SKILL_AGENT_TARGETS) {
    for (const dir of target.projectDirs) {
      const list = dirToTargets.get(dir) ?? [];
      list.push(target.id);
      dirToTargets.set(dir, list);
    }
  }

  const recordedSet = recordedAgents ? new Set(recordedAgents) : null;
  const resolved = new Set<SkillAgentTarget>();

  for (const dir of foundDirs) {
    const candidates = dirToTargets.get(dir) ?? [];
    if (candidates.length > 1 && recordedSet) {
      const matched = candidates.filter((agent) => recordedSet.has(agent));
      if (matched.length > 0) {
        for (const agent of matched) resolved.add(agent);
        continue;
      }
    }
    for (const agent of candidates) resolved.add(agent);
  }

  return SKILL_AGENT_TARGETS.map((target) => target.id).filter((id) => resolved.has(id));
}

async function listPluginFsCompanionFiles(
  fs: PluginFs,
  skillRootDir: string,
  relPrefix = '',
  depth = 0
): Promise<string[]> {
  if (depth > MAX_COMPANION_SCAN_DEPTH) return [];
  const currentDir = relPrefix ? `${skillRootDir}/${relPrefix}` : skillRootDir;
  const entries = await fs.list(currentDir);
  const results: string[] = [];

  for (const entry of entries) {
    if (!entry || entry === '.git') continue;
    const relPath = relPrefix ? `${relPrefix}/${entry}` : entry;
    const fullPath = `${skillRootDir}/${relPath}`;
    const children = await fs.list(fullPath);
    if (children.length > 0) {
      const nested = await listPluginFsCompanionFiles(fs, skillRootDir, relPath, depth + 1);
      results.push(...nested);
    } else if (relPath !== 'SKILL.md' && isSafeCompanionFilePath(relPath)) {
      try {
        const content = await fs.read(fullPath);
        if (content !== null) {
          results.push(relPath);
        }
      } catch {
        // Ignore empty directories or unreadable entries (e.g. EISDIR)
      }
    }
  }

  return results.sort();
}

async function readGlobalSkillBundle(
  fs: PluginFs,
  searchDirs: readonly string[],
  name: string
): Promise<{ skillMdContent: string; files: SkillCompanionFile[] } | null> {
  for (const dir of searchDirs) {
    const skillRoot = `${dir}/${name}`;
    const skillMdContent = await fs.read(`${skillRoot}/SKILL.md`);
    if (skillMdContent === null) continue;
    const companionPaths = await listPluginFsCompanionFiles(fs, skillRoot);
    const files: SkillCompanionFile[] = [];
    for (const relPath of companionPaths) {
      const content = await fs.read(`${skillRoot}/${relPath}`);
      if (content !== null) {
        files.push({ path: relPath, content });
      }
    }
    return { skillMdContent, files };
  }
  return null;
}

async function readProjectSkillBundle(
  projectFs: ProjectFsHelper,
  searchDirs: readonly string[],
  name: string
): Promise<{ skillMdContent: string; files: SkillCompanionFile[] } | null> {
  for (const dir of searchDirs) {
    const skillRoot = `${dir}/${name}`;
    const skillMdContent = await projectFs.read(`${skillRoot}/SKILL.md`);
    if (skillMdContent === null) continue;
    const companionPaths = await projectFs.listCompanionFiles(skillRoot);
    const files: SkillCompanionFile[] = [];
    for (const relPath of companionPaths) {
      const content = await projectFs.read(`${skillRoot}/${relPath}`);
      if (content !== null) {
        files.push({ path: relPath, content });
      }
    }
    return { skillMdContent, files };
  }
  return null;
}

function isFileNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function createProjectFs(projectPath: string): ProjectFsHelper {
  const absRoot = path.resolve(projectPath);

  function resolveSafe(relPath: string): string {
    const abs = path.resolve(absRoot, relPath);
    const rootWithSep = absRoot.endsWith(path.sep) ? absRoot : absRoot + path.sep;
    const absWithSep = abs.endsWith(path.sep) ? abs : abs + path.sep;
    if (!absWithSep.startsWith(rootWithSep) && abs !== absRoot) {
      throw new Error(`Project skills fs: path escape attempt: ${relPath}`);
    }
    return abs;
  }

  async function scanCompanionDir(
    skillAbsDir: string,
    relPrefix: string,
    depth: number
  ): Promise<string[]> {
    if (depth > MAX_COMPANION_SCAN_DEPTH) return [];
    const currentAbs = relPrefix ? path.join(skillAbsDir, relPrefix) : skillAbsDir;
    let dirents;
    try {
      dirents = await nodeFs.readdir(currentAbs, { withFileTypes: true });
    } catch (error) {
      if (isFileNotFound(error)) return [];
      throw error;
    }

    const results: string[] = [];
    for (const dirent of dirents) {
      if (!dirent.name || dirent.name === '.git') continue;
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        const nested = await scanCompanionDir(skillAbsDir, relPath, depth + 1);
        results.push(...nested);
      } else if (dirent.isFile() && relPath !== 'SKILL.md' && isSafeCompanionFilePath(relPath)) {
        results.push(relPath);
      }
    }
    return results.sort();
  }

  return {
    root: absRoot,
    async read(relPath: string): Promise<string | null> {
      try {
        return await nodeFs.readFile(resolveSafe(relPath), 'utf-8');
      } catch (error) {
        if (isFileNotFound(error)) return null;
        throw error;
      }
    },
    async write(relPath: string, content: string): Promise<void> {
      const abs = resolveSafe(relPath);
      await nodeFs.mkdir(path.dirname(abs), { recursive: true });
      const tmpPath = `${abs}.${randomUUID()}.tmp`;
      try {
        await nodeFs.writeFile(tmpPath, content, 'utf-8');
        await nodeFs.rename(tmpPath, abs);
      } catch (error) {
        await nodeFs.rm(tmpPath, { force: true }).catch(() => {});
        throw error;
      }
    },
    async delete(relPath: string): Promise<void> {
      await nodeFs.rm(resolveSafe(relPath), { recursive: true, force: true });
    },
    async exists(relPath: string): Promise<boolean> {
      try {
        await nodeFs.access(resolveSafe(relPath));
        return true;
      } catch {
        return false;
      }
    },
    async listDirNames(relPath: string): Promise<string[]> {
      try {
        const dirents = await nodeFs.readdir(resolveSafe(relPath), { withFileTypes: true });
        return dirents
          .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
          .map((dirent) => dirent.name)
          .sort();
      } catch (error) {
        if (isFileNotFound(error)) return [];
        throw error;
      }
    },
    async listCompanionFiles(skillDirRelPath: string): Promise<string[]> {
      const abs = resolveSafe(skillDirRelPath);
      return scanCompanionDir(abs, '', 0);
    },
  };
}

async function readGlobalProvenance(fs: PluginFs): Promise<Record<string, SkillInstallRecord>> {
  const raw = await fs.read(SKILLSH_INSTALLS_PATH);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, SkillInstallRecord>;
  } catch {
    return {};
  }
}

async function writeGlobalProvenance(
  fs: PluginFs,
  records: Record<string, SkillInstallRecord>
): Promise<void> {
  await fs.write(SKILLSH_INSTALLS_PATH, JSON.stringify(records, null, 2));
}

async function readProjectProvenance(
  projectFs: ProjectFsHelper
): Promise<Record<string, SkillInstallRecord>> {
  const raw = await projectFs.read(PROJECT_META_REL_PATH);
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, SkillInstallRecord>;
  } catch {
    return {};
  }
}

async function writeProjectProvenance(
  projectFs: ProjectFsHelper,
  records: Record<string, SkillInstallRecord>
): Promise<void> {
  await projectFs.write(PROJECT_META_REL_PATH, JSON.stringify(records, null, 2));
}
