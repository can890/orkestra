import {
  defineContract,
  fallible,
  liveLog,
  liveModel,
  liveState,
  procedure,
} from '@orkestra/wire/rpc';
import { z } from 'zod';
import { agentAuthStatusSchema } from '#services/agent-plugins/api/plugins/capabilities/auth';
import {
  accountUsageSchema,
  consumeAccountUsageResetCreditResultSchema,
} from './account-usage';
import { installMcpOAuthInputSchema } from './mcp-oauth';
import {
  agentConfigAuthErrorSchema,
  agentConfigListSchema,
  agentConfigMcpErrorSchema,
  agentConfigSkillsErrorSchema,
  createSkillInputSchema,
  hooksStatusSchema,
  installedSkillsSchema,
  installSkillsBatchInputSchema,
  installSkillsBatchOutputSchema,
  listProjectSkillsInputSchema,
  markUrlHandledCommandSchema,
  mcpServerListSchema,
  mcpServerSchema,
  providerCommandSchema,
  removeSkillInputSchema,
  resizeLoginCommandSchema,
  sendLoginInputCommandSchema,
  skillInstallPayloadSchema,
  startLoginCommandSchema,
  syncSkillAgentsInputSchema,
} from './schemas';

export const agentConfigContract = defineContract({
  agents: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: agentConfigListSchema }),
    },
  }),
  accountUsage: procedure({
    input: providerCommandSchema.extend({ env: z.record(z.string(), z.string()).optional() }),
    output: accountUsageSchema,
  }),
  consumeResetCredit: procedure({
    input: providerCommandSchema.extend({
      env: z.record(z.string(), z.string()).optional(),
      creditId: z.string().min(1).max(256).optional(),
      idempotencyKey: z.string().min(1).max(128).optional(),
    }),
    output: consumeAccountUsageResetCreditResultSchema,
  }),
  hooksStatus: procedure({
    input: providerCommandSchema,
    output: hooksStatusSchema,
  }),

  startLogin: fallible({
    input: startLoginCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  cancelLogin: fallible({
    input: providerCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  sendLoginInput: fallible({
    input: sendLoginInputCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  resizeLogin: fallible({
    input: resizeLoginCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  markUrlHandled: fallible({
    input: markUrlHandledCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  refreshAuthStatus: fallible({
    input: providerCommandSchema,
    data: agentAuthStatusSchema,
    error: agentConfigAuthErrorSchema,
  }),
  loginOutput: liveLog({ key: providerCommandSchema }),

  mcpServers: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: mcpServerListSchema }),
    },
  }),
  installMcpOAuth: fallible({
    input: installMcpOAuthInputSchema,
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  saveMcpServer: fallible({
    input: z.object({ server: mcpServerSchema }),
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  removeMcpServer: fallible({
    input: z.object({ name: z.string() }),
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  removeMcpForAgent: fallible({
    input: providerCommandSchema.extend({ name: z.string() }),
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  listMcpForAgent: fallible({
    input: providerCommandSchema,
    data: z.object({ servers: mcpServerListSchema }),
    error: agentConfigMcpErrorSchema,
  }),

  skills: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: installedSkillsSchema }),
    },
  }),
  installSkill: fallible({
    input: z.object({ skill: skillInstallPayloadSchema }),
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
  installSkillsBatch: fallible({
    input: installSkillsBatchInputSchema,
    data: installSkillsBatchOutputSchema,
    error: agentConfigSkillsErrorSchema,
  }),
  listProjectSkills: fallible({
    input: listProjectSkillsInputSchema,
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
  syncSkillAgents: fallible({
    input: syncSkillAgentsInputSchema,
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
  removeSkill: fallible({
    input: removeSkillInputSchema,
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
  createSkill: fallible({
    input: createSkillInputSchema,
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
});

export type AgentConfigContract = typeof agentConfigContract;
