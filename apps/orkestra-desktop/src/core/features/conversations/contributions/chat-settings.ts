import { z } from 'zod';
import {
  DEFAULT_CONTEXT_HANDOFF_THRESHOLD,
  MAX_CONTEXT_HANDOFF_THRESHOLD,
  MIN_CONTEXT_HANDOFF_THRESHOLD,
} from '@core/features/conversations/api/context-handoff-policy';
import { modelFallbackEntrySchema } from '@core/features/usage-limits/api/fallback-policy';
import type { ChatSettings } from '@core/primitives/app-settings/api';
import { defineSettingsContribution } from '@core/primitives/settings/api';

const chatSettingsSchema = z.object({
  workingTurnSubmitMode: z.enum(['queue', 'steer-cancel']).default('steer-cancel'),
  showContextCompactionBanner: z.boolean().default(true),
  contextHandoffSuggestion: z.boolean().default(true),
  contextHandoffThreshold: z
    .number()
    .int()
    .min(MIN_CONTEXT_HANDOFF_THRESHOLD)
    .max(MAX_CONTEXT_HANDOFF_THRESHOLD)
    .default(DEFAULT_CONTEXT_HANDOFF_THRESHOLD),
  autoCollapseCompletedTurns: z.boolean().default(true),
  toolCallVisibility: z.enum(['showAll', 'hideSuccessful', 'hideAll', 'zen']).default('showAll'),
  autoOpenDocuments: z.boolean().default(true),
  autoFallbackOnRateLimit: z.boolean().default(false),
  fallbackModels: z.array(modelFallbackEntrySchema).max(10).default([]),
});

export const chatSettingsContribution = defineSettingsContribution<'chat', ChatSettings>({
  key: 'chat',
  schema: chatSettingsSchema,
  defaults: {
    workingTurnSubmitMode: 'steer-cancel',
    showContextCompactionBanner: true,
    contextHandoffSuggestion: true,
    contextHandoffThreshold: DEFAULT_CONTEXT_HANDOFF_THRESHOLD,
    autoCollapseCompletedTurns: true,
    toolCallVisibility: 'showAll',
    autoOpenDocuments: true,
    autoFallbackOnRateLimit: false,
    fallbackModels: [],
  },
});
