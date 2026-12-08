import { hostRefSchema } from '@orkestra/core/primitives/host/api';
import {
  SKILL_GROUP_META,
  skillActivityEventSchema,
  skillActivityStatusSchema,
  skillActivityTriggerSchema,
  skillGroupSchema,
  skillTelemetrySnapshotSchema,
  type SkillGroup,
  type SkillTelemetrySnapshot,
} from '@orkestra/core/primitives/skills/api';
import {
  agentConfigContract,
  agentConfigSkillsErrorSchema,
  installedSkillsSchema,
  installSkillsBatchOutputSchema,
} from '@orkestra/core/runtimes/agent-config/api';
import { runtimeResolveErrorSchema } from '@orkestra/core/services/runtime-broker/api';
import { defineContract, fallible, liveModel, liveState, procedure } from '@orkestra/wire/rpc';
import { z } from 'zod';

const hostInputSchema = z.object({ host: hostRefSchema });
const skillsErrorSchema = z.union([agentConfigSkillsErrorSchema, runtimeResolveErrorSchema]);

export const recordSkillActivityInputSchema = z.object({
  skillId: z.string().min(1),
  skillName: z.string().min(1).optional(),
  category: z.string().optional(),
  group: skillGroupSchema.optional(),
  provider: z.string().optional(),
  conversationId: z.string().optional(),
  status: skillActivityStatusSchema.optional(),
  trigger: skillActivityTriggerSchema.optional(),
  detail: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  version: z.string().optional(),
});

export type RecordSkillActivityInput = z.infer<typeof recordSkillActivityInputSchema>;

export function createEmptySkillTelemetrySnapshot(lastUpdatedAt = ''): SkillTelemetrySnapshot {
  const groups = Object.keys(SKILL_GROUP_META) as SkillGroup[];
  return {
    events: [],
    groupLoads: groups.map((group) => ({
      group,
      label: SKILL_GROUP_META[group].label,
      calls: 0,
      activeCount: 0,
    })),
    dispatches: [],
    totalCalls: 0,
    activeCount: 0,
    lastUpdatedAt,
  };
}

export const remoteSkillSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  group: z.string().optional(),
});
export type RemoteSkillSummary = z.infer<typeof remoteSkillSummarySchema>;

export const skillsDomain = 'skills' as const;

export const skillsContract = defineContract({
  listRemoteInstalled: procedure({
    input: z.void(),
    output: z.array(remoteSkillSummarySchema),
  }),
  installed: liveModel({
    key: hostInputSchema,
    states: {
      list: liveState({ data: installedSkillsSchema }),
    },
  }),
  install: fallible({
    input: agentConfigContract.installSkill.input.extend(hostInputSchema.shape),
    data: z.object({ skills: installedSkillsSchema }),
    error: skillsErrorSchema,
  }),
  installBatch: fallible({
    input: agentConfigContract.installSkillsBatch.input.extend(hostInputSchema.shape),
    data: installSkillsBatchOutputSchema,
    error: skillsErrorSchema,
  }),
  listProject: fallible({
    input: agentConfigContract.listProjectSkills.input.extend(hostInputSchema.shape),
    data: z.object({ skills: installedSkillsSchema }),
    error: skillsErrorSchema,
  }),
  syncAgents: fallible({
    input: agentConfigContract.syncSkillAgents.input.extend(hostInputSchema.shape),
    data: z.object({ skills: installedSkillsSchema }),
    error: skillsErrorSchema,
  }),
  remove: fallible({
    input: agentConfigContract.removeSkill.input.extend(hostInputSchema.shape),
    data: z.object({ skills: installedSkillsSchema }),
    error: skillsErrorSchema,
  }),
  create: fallible({
    input: agentConfigContract.createSkill.input.extend(hostInputSchema.shape),
    data: z.object({ skills: installedSkillsSchema }),
    error: skillsErrorSchema,
  }),
  telemetry: liveModel({
    key: z.void().optional(),
    states: {
      snapshot: liveState({ data: skillTelemetrySnapshotSchema }),
    },
  }),
  recordActivity: fallible({
    input: recordSkillActivityInputSchema,
    data: z.object({
      event: skillActivityEventSchema,
      snapshot: skillTelemetrySnapshotSchema,
    }),
    error: skillsErrorSchema,
  }),
  clearActivity: fallible({
    input: z.void(),
    data: z.object({ snapshot: skillTelemetrySnapshotSchema }),
    error: skillsErrorSchema,
  }),
});

export type SkillsContract = typeof skillsContract;
