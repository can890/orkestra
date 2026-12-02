import { defineContract, eventStream, fallible, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';

export const desktopAppsDomain = 'desktopApps' as const;

/** Kurulu bir masaüstü uygulamasının HTML/SVG kaynağı için üst boyut sınırı (4 MB). */
export const DESKTOP_APP_MAX_HTML_BYTES = 4 * 1024 * 1024;

export const DESKTOP_APP_PERMISSION_TIERS = ['default', 'app', 'full'] as const;
export type DesktopAppPermissionTier = (typeof DESKTOP_APP_PERMISSION_TIERS)[number];

export const DESKTOP_APP_PERMISSION_KEYS = [
  'notifications',
  'menuBar',
  'globalShortcuts',
  'alwaysOnTop',
  'aiAndConnectors',
  'fullComputerAccess',
] as const;
export type DesktopAppPermissionKey = (typeof DESKTOP_APP_PERMISSION_KEYS)[number];

export const desktopAppPermissionsSchema = z.object({
  tier: z.enum(DESKTOP_APP_PERMISSION_TIERS),
  notifications: z.boolean(),
  menuBar: z.boolean(),
  globalShortcuts: z.boolean(),
  alwaysOnTop: z.boolean(),
  aiAndConnectors: z.boolean(),
  fullComputerAccess: z.boolean(),
});
export type DesktopAppPermissions = z.infer<typeof desktopAppPermissionsSchema>;

export const desktopAppIconSchema = z.object({
  emoji: z.string().min(1).max(16),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  backgroundColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  customSvg: z
    .string()
    .max(64 * 1024)
    .optional(),
});
export type DesktopAppIconSpec = z.infer<typeof desktopAppIconSchema>;

export const desktopAppSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('widget'),
    conversationId: z.string().optional(),
    widgetId: z.string().optional(),
    title: z.string(),
  }),
  z.object({
    kind: z.literal('file'),
    filePath: z.string(),
    workspacePath: z.string().optional(),
  }),
  z.object({
    kind: z.literal('inline'),
    label: z.string(),
  }),
]);
export type DesktopAppSource = z.infer<typeof desktopAppSourceSchema>;

export const desktopAppWindowOptionsSchema = z.object({
  width: z.number().int().min(320).max(2400).default(920),
  height: z.number().int().min(260).max(1800).default(680),
  alwaysOnTop: z.boolean().default(false),
  startInMenuBar: z.boolean().default(false),
});
export type DesktopAppWindowOptions = z.infer<typeof desktopAppWindowOptionsSchema>;

export type DesktopAppErrorCode =
  | 'invalid-input'
  | 'too-large'
  | 'not-found'
  | 'os-install-failed'
  | 'launch-failed'
  | 'sync-failed';

export type DesktopAppError = {
  code: DesktopAppErrorCode;
  message: string;
};

export interface DesktopAppInfo {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly icon: DesktopAppIconSpec;
  readonly source: DesktopAppSource;
  readonly permissions: DesktopAppPermissions;
  readonly window: DesktopAppWindowOptions;
  readonly codeHash: string;
  readonly approvedCodeHash: string;
  /** Kaynak kod güncellendikten sonra yüksek yetkiler için yeniden onay gerekiyorsa true. */
  readonly pendingReapproval: boolean;
  readonly osBundlePath: string | null;
  readonly aiRequestCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastLaunchedAt: number | null;
  readonly isRunning: boolean;
  readonly isMenuBarActive: boolean;
  readonly codeSizeBytes: number;
}

export type DesktopAppEvent =
  | { type: 'changed' }
  | { type: 'launched'; appId: string }
  | { type: 'stopped'; appId: string }
  | { type: 'code-synced'; appId: string; pendingReapproval: boolean };

export function defaultDesktopAppPermissions(
  tier: DesktopAppPermissionTier = 'default'
): DesktopAppPermissions {
  if (tier === 'full') {
    return {
      tier: 'full',
      notifications: true,
      menuBar: true,
      globalShortcuts: true,
      alwaysOnTop: true,
      aiAndConnectors: true,
      fullComputerAccess: true,
    };
  }
  if (tier === 'app') {
    return {
      tier: 'app',
      notifications: true,
      menuBar: true,
      globalShortcuts: false,
      alwaysOnTop: false,
      aiAndConnectors: true,
      fullComputerAccess: false,
    };
  }
  return {
    tier: 'default',
    notifications: false,
    menuBar: false,
    globalShortcuts: false,
    alwaysOnTop: false,
    aiAndConnectors: false,
    fullComputerAccess: false,
  };
}

/** Verilen granüler bayraklara göre tutarlı kademe (`default` | `app` | `full`) hesaplar. */
export function normalizeDesktopAppPermissions(
  input: Partial<DesktopAppPermissions>
): DesktopAppPermissions {
  const fullComputerAccess = Boolean(input.fullComputerAccess);
  const notifications = Boolean(input.notifications);
  const menuBar = Boolean(input.menuBar);
  const globalShortcuts = Boolean(input.globalShortcuts);
  const alwaysOnTop = Boolean(input.alwaysOnTop);
  const aiAndConnectors = Boolean(input.aiAndConnectors);
  const anyAppPerm = notifications || menuBar || globalShortcuts || alwaysOnTop || aiAndConnectors;
  const tier: DesktopAppPermissionTier = fullComputerAccess
    ? 'full'
    : anyAppPerm
      ? 'app'
      : 'default';
  return {
    tier,
    notifications,
    menuBar,
    globalShortcuts,
    alwaysOnTop,
    aiAndConnectors,
    fullComputerAccess,
  };
}

export function hasElevatedPermissions(permissions: DesktopAppPermissions): boolean {
  return (
    permissions.fullComputerAccess ||
    permissions.aiAndConnectors ||
    permissions.globalShortcuts ||
    permissions.menuBar ||
    permissions.notifications
  );
}

export const desktopAppsContract = defineContract({
  list: procedure({
    input: z.void(),
    output: z.array(z.custom<DesktopAppInfo>()),
  }),
  get: fallible({
    input: z.object({ id: z.string() }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  findBySource: procedure({
    input: z.object({
      kind: z.enum(['widget', 'file', 'inline']),
      filePath: z.string().optional(),
      conversationId: z.string().optional(),
      widgetId: z.string().optional(),
      title: z.string().optional(),
    }),
    output: z.custom<DesktopAppInfo | null>(),
  }),
  install: fallible({
    input: z.object({
      /** Varsa mevcut uygulamayı günceller. */
      existingId: z.string().optional(),
      name: z.string().min(1).max(80),
      description: z.string().max(240).optional(),
      html: z.string().min(1),
      icon: desktopAppIconSchema.optional(),
      source: desktopAppSourceSchema,
      permissions: desktopAppPermissionsSchema.optional(),
      window: desktopAppWindowOptionsSchema.partial().optional(),
      launchAfterInstall: z.boolean().optional(),
    }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  updateCode: fallible({
    input: z.object({
      id: z.string(),
      html: z.string().min(1),
      autoApprove: z.boolean().optional(),
    }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  updateSettings: fallible({
    input: z.object({
      id: z.string(),
      name: z.string().min(1).max(80).optional(),
      description: z.string().max(240).optional(),
      icon: desktopAppIconSchema.optional(),
      permissions: desktopAppPermissionsSchema.optional(),
      window: desktopAppWindowOptionsSchema.partial().optional(),
    }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  approveUpdate: fallible({
    input: z.object({ id: z.string() }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  syncFromSource: fallible({
    input: z.object({ id: z.string() }),
    data: z.custom<{ app: DesktopAppInfo; updated: boolean }>(),
    error: z.custom<DesktopAppError>(),
  }),
  launch: fallible({
    input: z.object({ id: z.string() }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  stop: fallible({
    input: z.object({ id: z.string() }),
    data: z.custom<DesktopAppInfo>(),
    error: z.custom<DesktopAppError>(),
  }),
  uninstall: fallible({
    input: z.object({ id: z.string() }),
    data: z.object({ removed: z.literal(true) }),
    error: z.custom<DesktopAppError>(),
  }),
  revealBundle: fallible({
    input: z.object({ id: z.string() }),
    data: z.object({ path: z.string() }),
    error: z.custom<DesktopAppError>(),
  }),
  events: eventStream({
    key: z.void(),
    event: z.custom<DesktopAppEvent>(),
  }),
});
