import { z } from 'zod';

export const GUARD_TARGETS = ['command', 'path', 'tool', 'any'] as const;
export const guardTargetSchema = z.enum(GUARD_TARGETS);
export type GuardTarget = z.infer<typeof guardTargetSchema>;

export const GUARD_TARGET_LABELS: Record<GuardTarget, string> = {
  command: 'Terminal komutu',
  path: 'Dosya yolu',
  tool: 'Araç adı',
  any: 'Herhangi biri',
};

export const guardActionSchema = z.enum(['deny', 'warn']);
export type GuardAction = z.infer<typeof guardActionSchema>;

export const MAX_GUARD_RULES = 30;
export const MAX_POST_EDIT_CHECKS = 15;

export const guardRuleSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'Kimlik yalnızca harf, rakam, "_" ve "-" içerebilir'),
  name: z.string().max(80),
  enabled: z.boolean(),
  target: guardTargetSchema,
  /** Düzenli ifade (regex) ya da düz metin parçası; büyük/küçük harf duyarsız eşleşir. */
  pattern: z.string().trim().min(1, 'Desen boş olamaz').max(500),
  action: guardActionSchema,
  reason: z.string().trim().min(1, 'Açıklama boş olamaz').max(300),
  projectIds: z.array(z.string().min(1).max(128)).max(50),
});
export type GuardRule = z.infer<typeof guardRuleSchema>;

export const postEditCheckSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'Kimlik yalnızca harf, rakam, "_" ve "-" içerebilir'),
  name: z.string().max(80),
  enabled: z.boolean(),
  command: z
    .string()
    .trim()
    .min(1, 'Komut boş olamaz')
    .max(4000)
    .refine((value) => !value.includes('\0'), 'Komut NUL karakteri içeremez'),
  timeoutSec: z.number().int().min(1).max(300),
  autoFeedbackToAgent: z.boolean(),
  maxAutoRetries: z.number().int().min(1).max(3),
  projectIds: z.array(z.string().min(1).max(128)).max(50),
});
export type PostEditCheck = z.infer<typeof postEditCheckSchema>;

export const GUARD_RULE_PRESETS: readonly Omit<GuardRule, 'id'>[] = [
  {
    name: 'Gizli dosya (.env / anahtar) koruması',
    enabled: true,
    target: 'path',
    pattern: '(^|[\\\\/])(\\.env(\\..*)?|auth\\.json|credentials\\.json|id_rsa)$',
    action: 'deny',
    reason: 'Gizli ortam ve kimlik dosyalarına dokunulması güvenlik freniyle engellendi.',
    projectIds: [],
  },
  {
    name: 'Yıkıcı silme komutu (rm -rf) engeli',
    enabled: true,
    target: 'command',
    pattern: 'rm\\s+-[a-zA-Z]*r[a-zA-Z]*f|rm\\s+-[a-zA-Z]*f[a-zA-Z]*r',
    action: 'deny',
    reason: 'Yıkıcı rm -rf komutu güvenlik freniyle engellendi.',
    projectIds: [],
  },
  {
    name: 'Canlı dağıtım ve force-push kilidi',
    enabled: true,
    target: 'command',
    pattern: '\\b(git\\s+push\\s+.*--force|terraform\\s+apply|kubectl\\s+apply|wrangler\\s+deploy)\\b',
    action: 'deny',
    reason: 'Canlı dağıtım veya force-push komutu güvenlik freniyle engellendi.',
    projectIds: [],
  },
];

export interface GuardEvaluationInput {
  projectId?: string;
  toolName?: string;
  title?: string;
  command?: string;
  paths?: readonly string[];
}

export type GuardEvaluationResult =
  | {
      matched: true;
      ruleId: string;
      ruleName: string;
      action: GuardAction;
      reason: string;
      matchedText: string;
    }
  | { matched: false };

function matchesPattern(pattern: string, text: string): boolean {
  if (!text) return false;
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return text.toLowerCase().includes(pattern.toLowerCase());
  }
}

/**
 * Etkin güvenlik freni kurallarını verilen araç/izin çağrısı üzerinde değerlendirir.
 * İlk eşleşen `deny` kuralı her zaman `warn` kurallarının önüne geçer.
 */
export function evaluateGuardRules(
  rules: readonly GuardRule[],
  input: GuardEvaluationInput,
  options?: { paused?: boolean }
): GuardEvaluationResult {
  if (options?.paused) return { matched: false };

  let firstWarning: GuardEvaluationResult | null = null;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.projectIds.length > 0 && (!input.projectId || !rule.projectIds.includes(input.projectId))) {
      continue;
    }

    const candidates: string[] = [];
    if (rule.target === 'command' || rule.target === 'any') {
      if (input.command) candidates.push(input.command);
      if (input.title) candidates.push(input.title);
    }
    if (rule.target === 'path' || rule.target === 'any') {
      if (input.paths?.length) candidates.push(...input.paths);
      if (input.title) candidates.push(input.title);
      if (input.command) candidates.push(input.command);
    }
    if (rule.target === 'tool' || rule.target === 'any') {
      if (input.toolName) candidates.push(input.toolName);
      if (input.title) candidates.push(input.title);
    }

    const hit = candidates.find((text) => matchesPattern(rule.pattern, text));
    if (!hit) continue;

    const match: GuardEvaluationResult = {
      matched: true,
      ruleId: rule.id,
      ruleName: rule.name || rule.id,
      action: rule.action,
      reason: rule.reason,
      matchedText: hit.slice(0, 160),
    };
    if (rule.action === 'deny') return match;
    firstWarning ??= match;
  }

  return firstWarning ?? { matched: false };
}

export const postEditCheckFailureSchema = z.object({
  checkId: z.string(),
  checkName: z.string(),
  command: z.string(),
  exitCode: z.number().int().nullable(),
  output: z.string(),
  autoFeedbackToAgent: z.boolean(),
  maxAutoRetries: z.number().int().min(1).max(3),
});
export type PostEditCheckFailure = z.infer<typeof postEditCheckFailureSchema>;

export const postEditChecksRunResultSchema = z.object({
  ranCount: z.number().int().nonnegative(),
  passed: z.boolean(),
  failures: z.array(postEditCheckFailureSchema),
});
export type PostEditChecksRunResult = z.infer<typeof postEditChecksRunResultSchema>;

/** Düzenleme sonrası başarısız olan kontrol çıktılarını ajana iletilecek kısa hata metnine çevirir. */
export function formatPostEditFeedbackPrompt(failures: readonly PostEditCheckFailure[]): string {
  const blocks = failures.map((item) => {
    const trimmed = item.output.trim().slice(-2500) || '(çıktı yok)';
    return [
      `### ${item.checkName} (\`${item.command}\`, çıkış kodu: ${item.exitCode ?? '?'})`,
      '```text',
      trimmed,
      '```',
    ].join('\n');
  });
  return [
    'Düzenleme sonrası otomatik doğrulama kontrollerinde hata çıktı. Lütfen bu hataları düzeltip tekrar doğrula:',
    '',
    ...blocks,
  ].join('\n');
}
