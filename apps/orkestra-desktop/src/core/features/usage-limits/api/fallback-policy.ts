import { z } from 'zod';

export const modelFallbackEntrySchema = z.object({
  providerId: z.string().min(1).max(64),
  modelId: z.string().max(128).nullable().optional(),
  label: z.string().max(120).optional(),
});
export type ModelFallbackEntry = z.infer<typeof modelFallbackEntrySchema>;

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /\b429\b/i,
  /\b529\b/i,
  /resource[_\s-]*exhausted/i,
  /rate[\s_-]*limit/i,
  /too\s+many\s+requests/i,
  /quota\s*(exceeded|exhausted|reached|limit)/i,
  /usage\s*limit/i,
  /overloaded|capacity\s*(exceeded|exhausted|reached)|high\s+demand/i,
  /limit[^\s]*\s*(doldu|aşıldı)/i,
  /kota[^\s]*\s*(doldu|bitti|aşıldı)/i,
  /credit(s)?\s*(exhausted|depleted|insufficient)/i,
];

/** Hata metninin kota, hız sınırı veya model yoğunluğu kaynaklı olup olmadığını algılar. */
export function isRateLimitOrOverloadError(message: string | null | undefined): boolean {
  const text = message?.trim();
  if (!text) return false;
  return RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(text));
}

export function fallbackEntryKey(entry: Pick<ModelFallbackEntry, 'providerId' | 'modelId'>): string {
  return `${entry.providerId.toLowerCase()}::${(entry.modelId ?? '').toLowerCase()}`;
}

/**
 * Sıralı yedek model zincirinden mevcut ve daha önce denenmiş olanları atlayarak bir sonraki
 * kullanılabilir yedek modeli seçer.
 */
export function pickNextFallbackModel(
  chain: readonly ModelFallbackEntry[],
  currentProviderId: string | null | undefined,
  currentModelId: string | null | undefined,
  attemptedKeys: ReadonlySet<string> = new Set()
): ModelFallbackEntry | null {
  const currentKey = currentProviderId
    ? fallbackEntryKey({ providerId: currentProviderId, modelId: currentModelId ?? null })
    : null;
  const currentProviderLower = currentProviderId?.toLowerCase() ?? null;

  for (const entry of chain) {
    if (!entry.providerId.trim()) continue;
    const key = fallbackEntryKey(entry);
    if (attemptedKeys.has(key)) continue;
    if (currentKey && key === currentKey) continue;
    // Aynı sağlayıcıda model belirtilmediyse mevcut oturumla aynı sayılır; atla.
    if (!entry.modelId && currentProviderLower && entry.providerId.toLowerCase() === currentProviderLower) {
      continue;
    }
    return entry;
  }
  return null;
}
