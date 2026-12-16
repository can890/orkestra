import type { AdditionalGoogleRepo, SkillAgentTarget, SkillGroup, SkillScope } from './types';

export interface SkillAgentTargetDescriptor {
  id: SkillAgentTarget;
  label: string;
  cliAgentSlug: string;
  globalDirs: readonly string[];
  projectDirs: readonly string[];
}

export const SKILL_AGENT_TARGETS: readonly SkillAgentTargetDescriptor[] = [
  {
    id: 'universal',
    label: 'Universal (.agents)',
    cliAgentSlug: '*',
    globalDirs: ['.agents/skills'],
    projectDirs: ['.agents/skills'],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    cliAgentSlug: 'antigravity',
    globalDirs: ['.gemini/config/skills', '.gemini/antigravity/skills'],
    projectDirs: ['.agent/skills'],
  },
  {
    id: 'claude',
    label: 'Claude Code',
    cliAgentSlug: 'claude-code',
    globalDirs: ['.claude/skills'],
    projectDirs: ['.claude/skills'],
  },
  {
    id: 'codex',
    label: 'Codex',
    cliAgentSlug: 'codex',
    globalDirs: ['.codex/skills'],
    projectDirs: ['.agents/skills'],
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    cliAgentSlug: 'gemini-cli',
    globalDirs: ['.gemini/skills'],
    projectDirs: ['.gemini/skills'],
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    cliAgentSlug: 'kimi-code',
    globalDirs: ['.kimi/skills'],
    projectDirs: ['.agents/skills'],
  },
] as const;

export const DEFAULT_SKILL_AGENT_TARGETS: readonly SkillAgentTarget[] = [
  'universal',
  'antigravity',
  'claude',
  'codex',
  'gemini',
  'kimi',
] as const;

export const SKILL_GROUP_META: Record<
  SkillGroup,
  { label: string; shortLabel: string; color: string }
> = {
  find: { label: 'Discovery & Docs', shortLabel: 'FIND', color: '#3B82F6' },
  gemini: { label: 'Gemini & AI/ML', shortLabel: 'GEMINI', color: '#EF4444' },
  cloud: { label: 'Google Cloud & Infra', shortLabel: 'CLOUD', color: '#F59E0B' },
  data: { label: 'Data & Analytics', shortLabel: 'DATA', color: '#10B981' },
  security: { label: 'Security & Identity', shortLabel: 'SECURITY', color: '#8B5CF6' },
  ads: { label: 'Ads & Monetization', shortLabel: 'ADS', color: '#EC4899' },
  devtools: { label: 'DevTools & CI/CD', shortLabel: 'DEVTOOLS', color: '#06B6D4' },
  other: { label: 'Other & Custom', shortLabel: 'OTHER', color: '#64748B' },
};

export const GOOGLE_FEATURED_20_SLUGS: readonly string[] = [
  'finding-google-skills',
  'retrieving-developer-knowledge',
  'google-cloud-recipe-onboarding',
  'google-cloud-recipe-auth',
  'gemini-api',
  'gemini-interactions-api',
  'gemini-live-api',
  'developing-genkit-js',
  'google-cloud-solution-build-deploy-agents',
  'firebase-basics',
  'cloud-run-basics',
  'google-cloud-storage-basics',
  'bigquery-ai-ml',
  'gke-basics',
  'sign-in-with-google-web',
  'google-ads-api-quickstart',
  'google-mobile-ads-get-started',
  'google-analytics-data-api-basics',
  'google-cloud-release-radar',
  'litert-google-tensor',
] as const;

export const ADDITIONAL_GOOGLE_SKILL_REPOS: readonly AdditionalGoogleRepo[] = [
  {
    id: 'google-cloud-storage-ext',
    name: 'Advanced Google Cloud Storage Skills',
    repo: 'gemini-cli-extensions/google-cloud-storage',
    url: 'https://github.com/gemini-cli-extensions/google-cloud-storage',
    description: 'Advanced GCS operations, diagnostics, lifecycle, and optimization skills.',
    category: 'Infrastructure',
  },
  {
    id: 'google-agents-cli',
    name: 'Agent Development Kit (ADK) Skills',
    repo: 'google/agents-cli',
    url: 'https://github.com/google/agents-cli',
    description: 'Official Google ADK multi-agent authoring, testing, and deployment skills.',
    category: 'AI/ML',
  },
  {
    id: 'android-skills',
    name: 'Android Skills',
    repo: 'android/skills',
    url: 'https://github.com/android/skills',
    description: 'Official Android, Jetpack Compose, Gradle, and Play development skills.',
    category: 'Mobile & Platform',
  },
  {
    id: 'dart-skills',
    name: 'Dart Skills',
    repo: 'dart-lang/skills',
    url: 'https://github.com/dart-lang/skills',
    description: 'Official Dart language, tooling, testing, and package authoring skills.',
    category: 'Mobile & Platform',
  },
  {
    id: 'firebase-agent-skills',
    name: 'Firestore & Firebase Skills',
    repo: 'firebase/agent-skills',
    url: 'https://github.com/firebase/agent-skills',
    description: 'Official Firebase & Firestore rules, queries, and deployment skills.',
    subpath: 'skills/firebase-firestore',
    category: 'Databases and analytics',
  },
  {
    id: 'flutter-skills',
    name: 'Flutter Skills',
    repo: 'flutter/skills',
    url: 'https://github.com/flutter/skills',
    description: 'Official Flutter UI, state management, performance, and release skills.',
    category: 'Mobile & Platform',
  },
  {
    id: 'googlemaps-agent-skills',
    name: 'Google Maps Platform Skills',
    repo: 'googlemaps/agent-skills',
    url: 'https://github.com/googlemaps/agent-skills',
    description: 'Official Google Maps Platform Routes, Places, Geocoding, and SDK skills.',
    category: 'Developer tools',
  },
] as const;

export const FEATURED_COMMUNITY_SKILL_REPOS: readonly AdditionalGoogleRepo[] = [
  {
    id: 'cinetic-v3-studio',
    name: 'Cinetic v3 Motion Design Studio',
    repo: 'Leonxlnx/cinetic',
    url: 'https://github.com/Leonxlnx/cinetic',
    description:
      'Cinematic launch films, kinetic typography, animated UI and motion design studio for coding agents.',
    category: 'Motion & Video',
  },
] as const;

export function getAgentTargetDescriptor(id: SkillAgentTarget): SkillAgentTargetDescriptor {
  const found = SKILL_AGENT_TARGETS.find((item) => item.id === id);
  return found ?? SKILL_AGENT_TARGETS[0];
}

export function buildNpxSkillsAddCommand(options: {
  packageSource: string;
  skillNames?: readonly string[];
  scope?: SkillScope;
  agents?: readonly SkillAgentTarget[];
  yes?: boolean;
}): string {
  const parts = ['npx', 'skills', 'add', options.packageSource];
  if (options.skillNames && options.skillNames.length > 0) {
    parts.push('-s', ...options.skillNames);
  }
  if (options.scope === 'global') {
    parts.push('-g');
  }
  const agentSlugs = (options.agents ?? [])
    .filter((a) => a !== 'universal')
    .map((a) => getAgentTargetDescriptor(a).cliAgentSlug);
  if (agentSlugs.length > 0 && agentSlugs.length < SKILL_AGENT_TARGETS.length - 1) {
    parts.push('-a', ...agentSlugs);
  }
  if (options.yes) {
    parts.push('-y');
  }
  return parts.join(' ');
}
