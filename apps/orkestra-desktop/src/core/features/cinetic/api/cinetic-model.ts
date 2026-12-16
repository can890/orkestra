import { z } from 'zod';

export const CINETIC_VERSION = '3.0.0';
export const CINETIC_REPO = 'Leonxlnx/cinetic';
export const CINETIC_REPO_URL = 'https://github.com/Leonxlnx/cinetic';
export const CINETIC_SKILL_ID = 'cinetic-studio';

export const CINETIC_REQUIRED_PYTHON_PACKAGES = [
  'numpy',
  'scipy',
  'skia-python',
  'uharfbuzz',
  'opencv-python-headless',
] as const;

export const CINETIC_GUIDE_KEYS = [
  'skill',
  'launch',
  'effects',
  'directing',
  'type-and-vfx',
  'tools',
] as const;
export type CineticGuideKey = (typeof CINETIC_GUIDE_KEYS)[number];

export const CINETIC_CLI_TOOLS = [
  'fx_preview',
  'tempo',
  'review',
  'study',
  'rhythm',
  'listen',
  'lettering',
  'sound',
] as const;
export type CineticCliTool = (typeof CINETIC_CLI_TOOLS)[number];

export const cineticSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  autoTrigger: z.boolean().default(true),
  autoSyncSkills: z.boolean().default(true),
});

export type CineticSettings = z.infer<typeof cineticSettingsSchema>;

export const DEFAULT_CINETIC_SETTINGS: CineticSettings = {
  enabled: true,
  autoTrigger: true,
  autoSyncSkills: true,
};

export type CineticRuntimeStatus = {
  version: string;
  enabled: boolean;
  autoTrigger: boolean;
  autoSyncSkills: boolean;
  bundledAvailable: boolean;
  skillDir: string | null;
  scriptsDir: string | null;
  venvDir: string;
  python: {
    available: boolean;
    path: string | null;
    version: string | null;
    isManagedVenv: boolean;
  };
  ffmpeg: {
    available: boolean;
    path: string | null;
    ffprobePath: string | null;
    version: string | null;
  };
  deps: {
    ready: boolean;
    installed: string[];
    missing: string[];
  };
  syncedAgents: string[];
  ready: boolean;
  message: string | null;
  checkedAt: number;
};

export type CineticSetupResult = {
  ok: boolean;
  status: CineticRuntimeStatus;
  installedPackages: string[];
  syncedAgents: string[];
  message: string;
};

export type CineticSyncResult = {
  ok: boolean;
  syncedAgents: string[];
  skippedAgents: string[];
  skillDir: string | null;
  message: string;
};
