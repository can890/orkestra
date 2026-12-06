import { z } from 'zod';

export const skillSourceSchema = z.enum(['google', 'openai', 'anthropic', 'skillssh', 'local']);

export const skillGroupSchema = z.enum([
  'find',
  'gemini',
  'cloud',
  'data',
  'security',
  'ads',
  'devtools',
  'other',
]);

export const skillScopeSchema = z.enum(['global', 'project']);

export const skillAgentTargetSchema = z.enum([
  'universal',
  'antigravity',
  'claude',
  'codex',
  'gemini',
  'kimi',
]);

export const skillCompanionFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const skillFrontmatterSchema = z.object({
  name: z.string(),
  description: z.string(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  'allowed-tools': z.string().optional(),
});

export const catalogSkillSchema = z.object({
  id: z.string(),
  installId: z.string().optional(),
  displayName: z.string(),
  description: z.string(),
  source: skillSourceSchema,
  sourceUrl: z.string().optional(),
  entrypoint: z.string().optional(),
  iconUrl: z.string().optional(),
  brandColor: z.string().optional(),
  defaultPrompt: z.string().optional(),
  sourceRef: z.string().optional(),
  catalogSkillId: z.string().optional(),
  skillShPath: z.string().optional(),
  repo: z.string().optional(),
  repoPath: z.string().optional(),
  category: z.string().optional(),
  group: skillGroupSchema.optional(),
  version: z.string().optional(),
  publisher: z.string().optional(),
  featured: z.boolean().optional(),
  featuredRank: z.number().int().positive().optional(),
  installs: z.number().optional(),
  skillMdContent: z.string().optional(),
  frontmatter: skillFrontmatterSchema,
  installed: z.boolean(),
  localPath: z.string().optional(),
  scope: skillScopeSchema.optional(),
  projectPath: z.string().optional(),
  agents: z.array(skillAgentTargetSchema).optional(),
  companionFilePaths: z.array(z.string()).optional(),
  files: z.array(skillCompanionFileSchema).optional(),
  installedVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  contentHash: z.string().optional(),
  installedAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export const catalogIndexSchema = z.object({
  version: z.number(),
  lastUpdated: z.string(),
  skills: z.array(catalogSkillSchema),
});

export const skillInstallPayloadSchema = z.object({
  id: z.string(),
  installId: z.string().optional(),
  skillMdContent: z.string(),
  source: skillSourceSchema.optional(),
  sourceRef: z.string().optional(),
  catalogSkillId: z.string().optional(),
  skillShPath: z.string().optional(),
  iconUrl: z.string().optional(),
  repo: z.string().optional(),
  repoPath: z.string().optional(),
  category: z.string().optional(),
  group: skillGroupSchema.optional(),
  version: z.string().optional(),
  publisher: z.string().optional(),
  entrypoint: z.string().optional(),
  contentHash: z.string().optional(),
  files: z.array(skillCompanionFileSchema).optional(),
  agents: z.array(skillAgentTargetSchema).optional(),
  scope: skillScopeSchema.optional(),
  projectPath: z.string().optional(),
});

export const createSkillInputSchema = z.object({
  name: z.string(),
  description: z.string(),
  content: z.string().optional(),
  agents: z.array(skillAgentTargetSchema).optional(),
  scope: skillScopeSchema.optional(),
  projectPath: z.string().optional(),
});

export const skillActivityStatusSchema = z.enum(['active', 'ok', 'error']);

export const skillActivityTriggerSchema = z.enum([
  'read_skill',
  'mcp_tool',
  'dispatch',
  'install',
  'update',
]);

export const skillActivityEventSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  skillId: z.string(),
  skillName: z.string(),
  category: z.string().optional(),
  group: skillGroupSchema,
  provider: z.string().optional(),
  conversationId: z.string().optional(),
  status: skillActivityStatusSchema,
  trigger: skillActivityTriggerSchema,
  detail: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
});

export const skillGroupLoadSchema = z.object({
  group: skillGroupSchema,
  label: z.string(),
  calls: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
});

export const skillDispatchStatSchema = z.object({
  skillId: z.string(),
  skillName: z.string(),
  group: skillGroupSchema,
  calls: z.number().int().nonnegative(),
  lastUsedAt: z.string(),
  version: z.string().optional(),
});

export const skillTelemetrySnapshotSchema = z.object({
  events: z.array(skillActivityEventSchema),
  groupLoads: z.array(skillGroupLoadSchema),
  dispatches: z.array(skillDispatchStatSchema),
  totalCalls: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  lastUpdatedAt: z.string(),
});

export const skillPackageInspectResultSchema = z.object({
  source: z.string(),
  repo: z.string(),
  branch: z.string(),
  hasIndexJson: z.boolean(),
  hasPluginMarketplace: z.boolean(),
  skills: z.array(catalogSkillSchema),
});

export const skillUpdateCheckItemSchema = z.object({
  skillId: z.string(),
  installId: z.string(),
  repo: z.string().optional(),
  currentVersion: z.string().optional(),
  latestVersion: z.string().optional(),
  currentHash: z.string().optional(),
  latestHash: z.string().optional(),
  status: z.enum(['up-to-date', 'update-available', 'removed-upstream', 'unknown']),
});
