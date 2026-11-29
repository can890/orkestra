import { z } from 'zod';

export const doctorCategorySchema = z.enum(['agents', 'mcp', 'rules', 'hooks', 'system']);
export type DoctorCategory = z.infer<typeof doctorCategorySchema>;

export const doctorStatusSchema = z.enum(['ok', 'warn', 'error']);
export type DoctorStatus = z.infer<typeof doctorStatusSchema>;

export const harnessDoctorCheckSchema = z.object({
  id: z.string(),
  category: doctorCategorySchema,
  title: z.string(),
  status: doctorStatusSchema,
  summary: z.string(),
  detail: z.string().optional(),
  suggestion: z.string().optional(),
});
export type HarnessDoctorCheck = z.infer<typeof harnessDoctorCheckSchema>;

export const harnessDoctorReportSchema = z.object({
  scannedAt: z.number().int(),
  summary: z.object({
    ok: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
  }),
  estimatedMcpTokens: z.number().int().nonnegative(),
  estimatedRulesTokens: z.number().int().nonnegative(),
  checks: z.array(harnessDoctorCheckSchema),
});
export type HarnessDoctorReport = z.infer<typeof harnessDoctorReportSchema>;

export const DOCTOR_CATEGORY_LABELS: Record<DoctorCategory, string> = {
  agents: 'Ajan CLI',
  mcp: 'MCP Sunucuları',
  rules: 'Kurallar ve Yetenekler',
  hooks: 'Kancalar',
  system: 'Sistem',
};

/** `/doctor` veya `/doktor` komutunu tanır. */
export function isDoctorSlashCommand(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return trimmed === '/doctor' || trimmed === '/doktor';
}
