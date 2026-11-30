export type ContextTurnLike = {
  readonly items: readonly {
    readonly kind: string;
    readonly text?: unknown;
    readonly attachments?: unknown;
  }[];
};

export type ContextSegmentKey = 'system' | 'mcp' | 'files' | 'messages' | 'other';

export interface ContextBreakdownSegment {
  key: ContextSegmentKey;
  label: string;
  tokens: number;
  percentOfWindow: number;
  percentOfUsed: number;
  detail?: string;
}

export interface ContextBreakdownReport {
  totalUsed: number;
  contextSize: number;
  usedPercent: number;
  remainingTokens: number;
  hasLiveUsage: boolean;
  segments: ContextBreakdownSegment[];
  warnings: string[];
}

export interface ContextBreakdownInput {
  usage: { contextUsed: number; contextSize: number } | null;
  turns: readonly ContextTurnLike[];
  mcpServerCount: number;
  extraDirCount: number;
  pendingAttachmentCount?: number;
}

export const COMPACT_FOCUS_PRESETS: readonly string[] = [
  'Kararları ve dosya yollarını koru',
  'Hata ve test sonuçlarını koru',
  'Yalnızca son görevi tut',
];

const CHARS_PER_TOKEN = 3.8;
const BASE_SYSTEM_PROMPT_TOKENS = 4_200;
const TOKENS_PER_MCP_SERVER = 1_450;
const TOKENS_PER_EXTRA_DIR = 180;
const TOKENS_PER_IMAGE_ATTACHMENT = 1_600;

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.round(text.length / CHARS_PER_TOKEN));
}

function stringifySnippet(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/**
 * Canlı sohbet bağlamının kategorilere göre dağılımını hesaplar.
 * Sağlayıcı toplam kullanılan token bilgisini veriyorsa dilimleri toplamla tutarlı şekilde dengeler.
 */
export function computeContextBreakdown(input: ContextBreakdownInput): ContextBreakdownReport {
  let messageTokens = 0;
  let fileAndToolTokens = 0;
  let toolCallCount = 0;
  let attachmentCount = input.pendingAttachmentCount ?? 0;

  for (const turn of input.turns) {
    for (const item of turn.items) {
      if (item.kind === 'message') {
        const text = typeof item.text === 'string' ? item.text : '';
        messageTokens += estimateTextTokens(text);
        if (Array.isArray(item.attachments)) {
          attachmentCount += item.attachments.length;
        }
      } else if (item.kind === 'thinking' || item.kind === 'thought') {
        const text = typeof item.text === 'string' ? item.text : '';
        messageTokens += Math.round(estimateTextTokens(text) * 0.5);
      } else {
        toolCallCount += 1;
        const serialized = stringifySnippet(item);
        // Büyük araç çıktılarını makul üst sınırla tahmin et.
        fileAndToolTokens += Math.min(24_000, Math.max(120, estimateTextTokens(serialized)));
      }
    }
  }

  fileAndToolTokens += attachmentCount * TOKENS_PER_IMAGE_ATTACHMENT;

  const mcpTokens = Math.max(0, input.mcpServerCount) * TOKENS_PER_MCP_SERVER;
  const systemTokens =
    BASE_SYSTEM_PROMPT_TOKENS + Math.max(0, input.extraDirCount) * TOKENS_PER_EXTRA_DIR;

  const rawEstimatedTotal = systemTokens + mcpTokens + fileAndToolTokens + messageTokens;
  const hasLiveUsage = Boolean(input.usage && input.usage.contextSize > 0);
  const contextSize = hasLiveUsage ? input.usage!.contextSize : 200_000;
  const totalUsed = hasLiveUsage
    ? Math.max(0, Math.round(input.usage!.contextUsed))
    : rawEstimatedTotal;

  let adjSystem = systemTokens;
  let adjMcp = mcpTokens;
  let adjFiles = fileAndToolTokens;
  let adjMessages = messageTokens;
  let adjOther = 0;

  if (hasLiveUsage) {
    if (totalUsed === 0) {
      adjSystem = 0;
      adjMcp = 0;
      adjFiles = 0;
      adjMessages = 0;
      adjOther = 0;
    } else if (rawEstimatedTotal > totalUsed && rawEstimatedTotal > 0) {
      const scale = totalUsed / rawEstimatedTotal;
      adjSystem = Math.min(totalUsed, Math.round(systemTokens * scale));
      adjMcp = Math.min(Math.max(0, totalUsed - adjSystem), Math.round(mcpTokens * scale));
      adjFiles = Math.min(
        Math.max(0, totalUsed - adjSystem - adjMcp),
        Math.round(fileAndToolTokens * scale)
      );
      adjMessages = Math.max(0, totalUsed - adjSystem - adjMcp - adjFiles);
    } else {
      adjOther = Math.max(0, totalUsed - rawEstimatedTotal);
    }
  }

  const safeWindow = Math.max(1, contextSize);
  const safeUsed = Math.max(1, totalUsed);

  const rawSegments: Array<{
    key: ContextSegmentKey;
    label: string;
    tokens: number;
    detail?: string;
  }> = [
    {
      key: 'system',
      label: 'Sistem ve kurallar',
      tokens: adjSystem,
      detail:
        input.extraDirCount > 0 ? `+${input.extraDirCount} ek klasör bağlamı dahil` : undefined,
    },
    {
      key: 'mcp',
      label: 'MCP araç şemaları',
      tokens: adjMcp,
      detail: input.mcpServerCount > 0 ? `${input.mcpServerCount} aktif sunucu` : 'Aktif MCP yok',
    },
    {
      key: 'files',
      label: 'Dosya, araç ve ekler',
      tokens: adjFiles,
      detail:
        toolCallCount > 0 || attachmentCount > 0
          ? `${toolCallCount} araç adımı${attachmentCount > 0 ? `, ${attachmentCount} ek` : ''}`
          : undefined,
    },
    {
      key: 'messages',
      label: 'Sohbet mesajları',
      tokens: adjMessages,
      detail: `${input.turns.length} tur`,
    },
    ...(adjOther > 0
      ? [
          {
            key: 'other' as const,
            label: 'Diğer / önbellekli bağlam',
            tokens: adjOther,
            detail: 'Sağlayıcının ek sistem veya özet bağlamı',
          },
        ]
      : []),
  ];

  const segments: ContextBreakdownSegment[] = rawSegments.map((seg) => ({
    ...seg,
    percentOfWindow: Math.min(100, Number(((seg.tokens / safeWindow) * 100).toFixed(1))),
    percentOfUsed: totalUsed > 0 ? Math.min(100, Math.round((seg.tokens / safeUsed) * 100)) : 0,
  }));

  const usedPercent = Math.min(100, Math.round((totalUsed / safeWindow) * 100));
  const remainingTokens = Math.max(0, contextSize - totalUsed);

  const warnings: string[] = [];
  if (mcpTokens >= 15_000 || input.mcpServerCount >= 10) {
    warnings.push(
      `${input.mcpServerCount} MCP sunucusu bağlamın önemli bir kısmını tüketiyor; kullanılmayanları kapatabilirsiniz.`
    );
  }
  if (usedPercent >= 75) {
    warnings.push('Bağlam penceresi dolmaya yaklaştı; hedefli sıkıştırma ile önemli kararları koruyabilirsiniz.');
  }

  return {
    totalUsed,
    contextSize,
    usedPercent,
    remainingTokens,
    hasLiveUsage,
    segments,
    warnings,
  };
}

/** İsteğe bağlı odak metniyle `/compact` komutunu oluşturur. */
export function buildFocusedCompactCommand(focus?: string): string {
  const trimmed = focus?.trim();
  if (!trimmed) return '/compact';
  return `/compact ${trimmed}`;
}

/** `/context` veya `/baglam` komutunu tanır. */
export function isContextInspectSlashCommand(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return trimmed === '/context' || trimmed === '/baglam' || trimmed === '/bağlam';
}

export function formatTokensShort(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}
