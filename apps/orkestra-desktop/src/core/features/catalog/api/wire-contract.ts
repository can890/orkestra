import { mcpCatalogEntrySchema } from '@orkestra/core/primitives/mcp/api';
import {
  catalogIndexSchema,
  catalogSkillSchema,
  skillInstallPayloadSchema,
  skillPackageInspectResultSchema,
  skillUpdateCheckItemSchema,
} from '@orkestra/core/primitives/skills/api';
import { defineContract, fallible } from '@orkestra/wire/rpc';
import { z } from 'zod';

export const catalogErrorSchema = z.object({
  type: z.enum(['io', 'network', 'not-found', 'invalid-state']),
  message: z.string(),
  statusCode: z.number().int().optional(),
});

export const catalogVoidInputSchema = z.void().optional();

export const skillSearchInputSchema = z.object({
  query: z.string(),
});

export const skillIdInputSchema = z.object({
  skillId: z.string(),
});

export const inspectSkillPackageInputSchema = z.object({
  source: z.string().min(1),
});

export const resolvePackageSkillsInputSchema = z.object({
  source: z.string().min(1),
  skillNames: z.array(z.string()).optional(),
});

export const checkSkillUpdatesInputSchema = z.object({
  installed: z.array(catalogSkillSchema),
});

export const mcpCatalogInputSchema = z
  .object({
    registryBaseUrl: z.url().optional(),
    search: z.string().optional(),
    featuredOnly: z.boolean().optional(),
  })
  .optional();

export const catalogDomain = 'catalog' as const;

export const catalogWireContract = defineContract({
  getSkillsCatalog: fallible({
    input: catalogVoidInputSchema,
    data: catalogIndexSchema,
    error: catalogErrorSchema,
  }),
  refreshSkillsCatalog: fallible({
    input: catalogVoidInputSchema,
    data: catalogIndexSchema,
    error: catalogErrorSchema,
  }),
  searchSkillSh: fallible({
    input: skillSearchInputSchema,
    data: z.array(catalogSkillSchema),
    error: catalogErrorSchema,
  }),
  resolveSkillInstall: fallible({
    input: skillIdInputSchema,
    data: skillInstallPayloadSchema,
    error: catalogErrorSchema,
  }),
  getSkillContent: fallible({
    input: skillIdInputSchema,
    data: catalogSkillSchema,
    error: catalogErrorSchema,
  }),
  inspectSkillPackage: fallible({
    input: inspectSkillPackageInputSchema,
    data: skillPackageInspectResultSchema,
    error: catalogErrorSchema,
  }),
  resolvePackageSkills: fallible({
    input: resolvePackageSkillsInputSchema,
    data: z.array(skillInstallPayloadSchema),
    error: catalogErrorSchema,
  }),
  checkSkillUpdates: fallible({
    input: checkSkillUpdatesInputSchema,
    data: z.array(skillUpdateCheckItemSchema),
    error: catalogErrorSchema,
  }),
  searchGoogleSkills: fallible({
    input: skillSearchInputSchema,
    data: z.array(catalogSkillSchema),
    error: catalogErrorSchema,
  }),
  getMcpCatalog: fallible({
    input: mcpCatalogInputSchema,
    data: z.array(mcpCatalogEntrySchema),
    error: catalogErrorSchema,
  }),
});

export type CatalogError = z.infer<typeof catalogErrorSchema>;
export type McpCatalogInput = z.infer<typeof mcpCatalogInputSchema>;
export type InspectSkillPackageInput = z.infer<typeof inspectSkillPackageInputSchema>;
export type ResolvePackageSkillsInput = z.infer<typeof resolvePackageSkillsInputSchema>;
export type CheckSkillUpdatesInput = z.infer<typeof checkSkillUpdatesInputSchema>;
export type CatalogWireContract = typeof catalogWireContract;
