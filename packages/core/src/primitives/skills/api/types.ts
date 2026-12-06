export type SkillSource = 'google' | 'openai' | 'anthropic' | 'skillssh' | 'local';

export type SkillGroup =
  | 'find'
  | 'gemini'
  | 'cloud'
  | 'data'
  | 'security'
  | 'ads'
  | 'devtools'
  | 'other';

export type SkillScope = 'global' | 'project';

export type SkillAgentTarget =
  | 'universal'
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'kimi';

export interface SkillCompanionFile {
  path: string;
  content: string;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  'allowed-tools'?: string;
}

export interface CatalogSkill {
  id: string;
  installId?: string;
  displayName: string;
  description: string;
  source: SkillSource;
  sourceUrl?: string;
  entrypoint?: string;
  iconUrl?: string;
  brandColor?: string;
  defaultPrompt?: string;
  sourceRef?: string;
  catalogSkillId?: string;
  skillShPath?: string;
  repo?: string;
  repoPath?: string;
  category?: string;
  group?: SkillGroup;
  version?: string;
  publisher?: string;
  featured?: boolean;
  featuredRank?: number;
  installs?: number;
  skillMdContent?: string;
  frontmatter: SkillFrontmatter;
  installed: boolean;
  localPath?: string;
  scope?: SkillScope;
  projectPath?: string;
  agents?: SkillAgentTarget[];
  companionFilePaths?: string[];
  files?: SkillCompanionFile[];
  installedVersion?: string;
  updateAvailable?: boolean;
  contentHash?: string;
  installedAt?: string;
  updatedAt?: string;
}

export interface CatalogIndex {
  version: number;
  lastUpdated: string;
  skills: CatalogSkill[];
}

export interface SkillInstallPayload {
  id: string;
  installId?: string;
  skillMdContent: string;
  source?: SkillSource;
  sourceRef?: string;
  catalogSkillId?: string;
  skillShPath?: string;
  iconUrl?: string;
  repo?: string;
  repoPath?: string;
  category?: string;
  group?: SkillGroup;
  version?: string;
  publisher?: string;
  entrypoint?: string;
  contentHash?: string;
  files?: SkillCompanionFile[];
  agents?: SkillAgentTarget[];
  scope?: SkillScope;
  projectPath?: string;
}

export type SkillActivityStatus = 'active' | 'ok' | 'error';

export type SkillActivityTrigger = 'read_skill' | 'mcp_tool' | 'dispatch' | 'install' | 'update';

export interface SkillActivityEvent {
  id: string;
  timestamp: string;
  skillId: string;
  skillName: string;
  category?: string;
  group: SkillGroup;
  provider?: string;
  conversationId?: string;
  status: SkillActivityStatus;
  trigger: SkillActivityTrigger;
  detail?: string;
  durationMs?: number;
}

export interface SkillGroupLoad {
  group: SkillGroup;
  label: string;
  calls: number;
  activeCount: number;
}

export interface SkillDispatchStat {
  skillId: string;
  skillName: string;
  group: SkillGroup;
  calls: number;
  lastUsedAt: string;
  version?: string;
}

export interface SkillTelemetrySnapshot {
  events: SkillActivityEvent[];
  groupLoads: SkillGroupLoad[];
  dispatches: SkillDispatchStat[];
  totalCalls: number;
  activeCount: number;
  lastUpdatedAt: string;
}

export interface AdditionalGoogleRepo {
  id: string;
  name: string;
  repo: string;
  url: string;
  description: string;
  subpath?: string;
  category: string;
}

export interface SkillPackageInspectResult {
  source: string;
  repo: string;
  branch: string;
  hasIndexJson: boolean;
  hasPluginMarketplace: boolean;
  skills: CatalogSkill[];
}

export interface SkillUpdateCheckItem {
  skillId: string;
  installId: string;
  repo?: string;
  currentVersion?: string;
  latestVersion?: string;
  currentHash?: string;
  latestHash?: string;
  status: 'up-to-date' | 'update-available' | 'removed-upstream' | 'unknown';
}
