import { z } from 'zod';

export type FeaturedMarketplace = Readonly<{
  source: string;
  name: string;
  description: string;
}>;

export const FEATURED_MARKETPLACES: readonly FeaturedMarketplace[] = [
  {
    source: 'google/skills',
    name: 'Google Official Plugins',
    description:
      'Resmi Google Cloud, BigQuery, AlloyDB, Spanner, Firestore, Looker, Data Cloud ve Google Home eklenti paketleri (Beceriler + MCP + Kurallar)',
  },
];

export const pluginPacksErrorSchema = z.object({
  type: z.literal('plugin-packs'),
  message: z.string(),
});
export type PluginPacksError = z.infer<typeof pluginPacksErrorSchema>;

export const marketplaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string(),
  url: z.string(),
  addedAt: z.number(),
});
export type Marketplace = z.infer<typeof marketplaceSchema>;

export const pluginSourceKindSchema = z.enum(['local', 'github', 'url', 'git-subdir']);
export type PluginSourceKind = z.infer<typeof pluginSourceKindSchema>;

export const marketplacePluginEntrySchema = z.object({
  name: z.string(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  category: z.string().optional(),
  policy: z.string().optional(),
  sourceKind: pluginSourceKindSchema.optional(),
  externalRef: z.string().optional(),
  /** Kurulabilir değilse nedeni (ör. geçersiz kaynak veya yol hatası). */
  unavailableReason: z.string().optional(),
  installed: z.boolean(),
});
export const marketplacePluginSchema = marketplacePluginEntrySchema;
export type MarketplacePlugin = z.infer<typeof marketplacePluginEntrySchema>;

export const marketplaceDetailSchema = z.object({
  marketplace: marketplaceSchema,
  plugins: z.array(marketplacePluginEntrySchema),
});
export type MarketplaceDetail = z.infer<typeof marketplaceDetailSchema>;

export const previewSkillSchema = z.object({
  installId: z.string(),
  description: z.string(),
  bytes: z.number(),
  companionFileCount: z.number().optional(),
  companionFiles: z.array(z.string()).optional(),
});
export type PreviewSkill = z.infer<typeof previewSkillSchema>;

export const previewRuleSchema = z.object({
  name: z.string(),
  relativePath: z.string(),
  content: z.string(),
});
export type PreviewRule = z.infer<typeof previewRuleSchema>;

export const previewMcpServerSchema = z.object({
  /** Agent yapılandırmalarına yazılacak son ad (eklenti adıyla önekli). */
  name: z.string(),
  sourceName: z.string(),
  transport: z.enum(['stdio', 'http']),
  /** Çalıştırılacak tam komut satırı (stdio) ya da URL (http). */
  commandLine: z.string(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  envPlaceholders: z.array(z.string()).optional(),
  cwd: z.string().optional(),
});
export type PreviewMcpServer = z.infer<typeof previewMcpServerSchema>;

export const pluginPreviewSchema = z.object({
  marketplaceId: z.string(),
  plugin: z.string(),
  displayName: z.string().optional(),
  version: z.string().optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  suggestedPrompts: z.array(z.string()).optional(),
  skills: z.array(previewSkillSchema),
  commands: z.array(z.object({ name: z.string(), promptId: z.string(), bytes: z.number() })),
  rules: z.array(previewRuleSchema).default([]),
  mcpServers: z.array(previewMcpServerSchema),
  /** Çalıştırılmayacak ya da kaydedilmeyecek öğeler (hook, alt ajan, desteklenmeyen MCP...). */
  unsupported: z.array(
    z.object({
      kind: z.enum(['hook', 'agent', 'mcp', 'skill', 'command', 'rule']),
      label: z.string(),
      detail: z.string().optional(),
    })
  ),
  /** Aynı adlı mevcut kayıtlar; doluysa kurulum engellenir. */
  conflicts: z.array(z.string()),
  /** Bu özetin özeti; kurulum aynı özetle onaylanmalıdır. */
  digest: z.string(),
});
export type PluginPreview = z.infer<typeof pluginPreviewSchema>;

export const installedPluginSummarySchema = z.object({
  marketplaceId: z.string(),
  plugin: z.string(),
  hostKey: z.string(),
  installedAt: z.number(),
  skills: z.array(z.string()),
  mcpServers: z.array(z.string()),
  prompts: z.array(z.string()),
});
export type InstalledPluginSummary = z.infer<typeof installedPluginSummarySchema>;

export const pluginPacksStateSchema = z.object({
  marketplaces: z.array(marketplaceSchema),
  installs: z.array(installedPluginSummarySchema),
});
export type PluginPacksState = z.infer<typeof pluginPacksStateSchema>;

export const uninstallResultSchema = z.object({
  removed: z.array(z.string()),
  /** Kullanıcı sonradan değiştirdiği için dokunulmayan kayıtlar. */
  kept: z.array(z.string()),
});
export type UninstallResult = z.infer<typeof uninstallResultSchema>;
