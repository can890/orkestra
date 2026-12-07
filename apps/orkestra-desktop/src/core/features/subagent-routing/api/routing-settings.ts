import { z } from 'zod';

/**
 * Akıllı ve limit farkındalıklı çapraz-sağlayıcı alt ajan yönlendirme ayarı.
 *
 * Varsayılan olarak AÇIKTIR: kullanıcı belirli bir yapay zeka veya model belirtmeden
 * "alt ajan çalıştır" dediğinde sistem görevin karmaşıklığına göre her yapay zekanın
 * en üstünün bir altı (Uygulama) ya da en üst (Muhakeme) son-nesil modelini seçer;
 * limiti eşik altında (varsayılan %3) veya tükenmiş/oturumu kapalı sağlayıcıları atlar.
 *
 * Katman sırası hafiften en üste doğrudur (context → execution → judgment).
 * Yapı çekirdekteki `SubagentRoutingPolicy` ile birebir aynıdır.
 */

export const SUBAGENT_PROVIDERS = [
  'antigravity',
  'codex',
  'claude',
  'kimi',
  'grok',
  'gemini',
] as const;

const candidateSchema = z.object({
  provider: z.enum(SUBAGENT_PROVIDERS),
  model: z.string().trim().min(1).max(128),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  enabled: z.boolean(),
});

const tierSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9-]+$/),
  label: z.string().min(1).max(60),
  enabled: z.boolean(),
  candidates: z.array(candidateSchema).max(20),
});

export const subagentRoutingSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  thresholdPercent: z.number().int().min(1).max(90).default(3),
  avoidParentScarceModels: z.boolean().default(true),
  autoClassifyTasks: z.boolean().default(true),
  runtimeFailover: z.boolean().default(true),
  allowAutonomousSelfDelegation: z.boolean().default(true),
  scarceModels: z.array(z.string().trim().min(1).max(128)).max(20),
  tiers: z.array(tierSchema).max(6),
});

export type SubagentRoutingSettings = z.infer<typeof subagentRoutingSettingsSchema>;
export type SubagentRoutingCandidateSetting = z.infer<typeof candidateSchema>;
export type SubagentRoutingTierSetting = z.infer<typeof tierSchema>;

export const DEFAULT_SUBAGENT_ROUTING_SETTINGS: SubagentRoutingSettings = {
  enabled: true,
  thresholdPercent: 3,
  avoidParentScarceModels: true,
  autoClassifyTasks: true,
  runtimeFailover: true,
  allowAutonomousSelfDelegation: true,
  scarceModels: ['claude-fable-*', 'claude-mythos-*'],
  tiers: [
    {
      id: 'context',
      label: 'Context gathering',
      enabled: true,
      candidates: [
        { provider: 'antigravity', model: 'gemini-4-hydrogen-high', enabled: true },
        { provider: 'codex', model: 'gpt-6.1-terra', effort: 'medium', enabled: true },
        { provider: 'claude', model: 'claude-haiku-5-5', effort: 'high', enabled: true },
        { provider: 'kimi', model: 'kimi-code/k3.1-pro', enabled: true },
        { provider: 'grok', model: 'grok-4.7-build-fast', enabled: true },
      ],
    },
    {
      id: 'execution',
      label: 'Execution',
      enabled: true,
      candidates: [
        { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', enabled: true },
        { provider: 'codex', model: 'gpt-6.2-astra', effort: 'high', enabled: true },
        { provider: 'antigravity', model: 'gemini-4-neon-high', enabled: true },
        { provider: 'kimi', model: 'kimi-code/k3.1-pro', enabled: true },
        { provider: 'grok', model: 'grok-4.7', enabled: true },
        { provider: 'antigravity', model: 'claude-sonnet-5-5-high', enabled: true },
      ],
    },
    {
      id: 'judgment',
      label: 'Judgment',
      enabled: true,
      candidates: [
        { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', enabled: true },
        { provider: 'claude', model: 'claude-opus-5-5', effort: 'high', enabled: true },
        { provider: 'antigravity', model: 'gemini-4-carbon-high', enabled: true },
        { provider: 'antigravity', model: 'gemini-4-neon-high', enabled: true },
        { provider: 'antigravity', model: 'claude-opus-5-5-high', enabled: true },
        { provider: 'kimi', model: 'kimi-code/k3.1-pro', enabled: true },
        { provider: 'grok', model: 'grok-4.7', enabled: true },
        { provider: 'claude', model: 'claude-fable-5-2', effort: 'high', enabled: true },
      ],
    },
  ],
};
