import type { ChatItem, PrefixTranscriptTurn, TranscriptTurn } from '@orkestra/chat-ui';
import { buildForkPrefixTurns, sliceTurnsUpToItem } from './fork-to-task';
import { collectHistoryTurns, type HistoryPageResult } from './handoff-history';
import type { HandoffRecord } from './handoff-store';
import { hydrateChainPrefixTurns, type VisibleTurnLike } from './switch-provider-in-place';

export const MAX_ANCESTOR_DEPTH = 32;

export type LoadHistoryPageFn = (
  conversationId: string,
  before?: number
) => Promise<
  | {
      success: true;
      data: {
        turns: readonly TranscriptTurn[];
        nextCursor: number | null;
        unavailable?: true;
      };
    }
  | { success: false; error: unknown }
>;

export type ForkAncestorHydrationDeps = {
  getRecord: (id: string) => HandoffRecord | undefined;
  loadHistoryPage: LoadHistoryPageFn;
};

function collectItemIds(items: readonly ChatItem[], into: Set<string>): void {
  for (const item of items) {
    if (item.id) into.add(item.id);
    const children = (item as ChatItem & { children?: readonly ChatItem[] }).children;
    if (children?.length) collectItemIds(children, into);
  }
}

function rewriteItemWithPrefix(item: ChatItem, prefix: string, usedItemIds: Set<string>): ChatItem {
  let nextId = `${prefix}:${item.id}`;
  let suffix = 1;
  while (usedItemIds.has(nextId)) {
    nextId = `${prefix}:${suffix++}:${item.id}`;
  }
  usedItemIds.add(nextId);

  const raw = item as ChatItem & { parentId?: string; children?: readonly ChatItem[] };
  if (!raw.parentId && !raw.children?.length) {
    return { ...item, id: nextId } as ChatItem;
  }
  return {
    ...raw,
    id: nextId,
    ...(raw.parentId ? { parentId: `${prefix}:${raw.parentId}` } : {}),
    ...(raw.children?.length
      ? {
          children: raw.children.map((child) => rewriteItemWithPrefix(child, prefix, usedItemIds)),
        }
      : {}),
  } as ChatItem;
}

function normalizePrefixSeqs(turns: readonly PrefixTranscriptTurn[]): PrefixTranscriptTurn[] {
  return turns.map((turn, idx) => ({
    ...turn,
    seq: -1_000_000 + idx,
  }));
}

function appendRawTurnsAsForkPrefix(
  existingPrefixTurns: readonly PrefixTranscriptTurn[],
  rawTurns: readonly VisibleTurnLike[]
): PrefixTranscriptTurn[] {
  if (existingPrefixTurns.length === 0) {
    return buildForkPrefixTurns(rawTurns);
  }

  const usedTurnIds = new Set<string>();
  const usedItemIds = new Set<string>();
  for (const turn of existingPrefixTurns) {
    usedTurnIds.add(turn.id);
    collectItemIds(turn.items, usedItemIds);
  }

  const convertedRaw: PrefixTranscriptTurn[] = rawTurns.map((turn, idx) => {
    const slot = existingPrefixTurns.length + idx;
    let nextTurnId = `fork:t:${slot}:${turn.id}`;
    let counter = 1;
    while (usedTurnIds.has(nextTurnId)) {
      nextTurnId = `fork:t:${slot}:${counter++}:${turn.id}`;
    }
    usedTurnIds.add(nextTurnId);

    const itemPrefix = `fork:i:${slot}`;
    return {
      id: nextTurnId,
      seq: -1_000_000 + slot,
      initiator: turn.initiator ?? 'user',
      items: (turn.items as readonly ChatItem[]).map((item) =>
        rewriteItemWithPrefix(item, itemPrefix, usedItemIds)
      ),
    };
  });

  return normalizePrefixSeqs([...existingPrefixTurns, ...convertedRaw]);
}

async function resolveRecursive(
  conversationId: string,
  deps: ForkAncestorHydrationDeps,
  visited: Set<string>,
  depth: number
): Promise<PrefixTranscriptTurn[]> {
  if (!conversationId || depth >= MAX_ANCESTOR_DEPTH || visited.has(conversationId)) {
    return [];
  }

  const record = deps.getRecord(conversationId);
  if (!record) return [];

  const nextVisited = new Set(visited);
  nextVisited.add(conversationId);

  if (record.mode === 'inline-handoff') {
    if (!record.chain?.length) return [];
    const firstSegmentId = record.chain[0]?.conversationId;
    const firstSegmentRecord = firstSegmentId ? deps.getRecord(firstSegmentId) : undefined;
    const forkAncestors =
      firstSegmentId && firstSegmentRecord?.mode === 'fork' && !nextVisited.has(firstSegmentId)
        ? await resolveRecursive(firstSegmentId, deps, nextVisited, depth + 1)
        : [];
    const chainTurns = await hydrateChainPrefixTurns(record.chain, deps.loadHistoryPage);
    if (forkAncestors.length === 0) return chainTurns;
    return normalizePrefixSeqs([...forkAncestors, ...chainTurns]);
  }

  if (record.mode === 'fork') {
    if (!record.sourceConversationId || nextVisited.has(record.sourceConversationId)) {
      return [];
    }

    let parentPrefix = await resolveRecursive(
      record.sourceConversationId,
      deps,
      nextVisited,
      depth + 1
    );
    if (parentPrefix.length === 0 && record.chain && record.chain.length > 0) {
      parentPrefix = await hydrateChainPrefixTurns(record.chain, deps.loadHistoryPage);
    }

    let sourceTurns: VisibleTurnLike[] = [];
    try {
      sourceTurns = (await collectHistoryTurns(
        (before) =>
          deps.loadHistoryPage(record.sourceConversationId, before) as Promise<HistoryPageResult>
      )) as unknown as VisibleTurnLike[];
    } catch {
      sourceTurns = [];
    }

    const combined: VisibleTurnLike[] = [
      ...(parentPrefix as unknown as VisibleTurnLike[]),
      ...sourceTurns,
    ];
    const sliced = sliceTurnsUpToItem(combined, record.sourceItemId);
    const parentSliceCount = Math.min(parentPrefix.length, sliced.length);
    const existingPrefixTurns = sliced.slice(
      0,
      parentSliceCount
    ) as unknown as PrefixTranscriptTurn[];
    const rawNewTurns = sliced.slice(parentSliceCount);

    return appendRawTurnsAsForkPrefix(existingPrefixTurns, rawNewTurns);
  }

  return [];
}

/**
 * Çok katmanlı çatal (`fork`-üzerine-`fork`) ve satır içi devir (`inline-handoff`) soy
 * zincirlerini döngü korumasıyla (en fazla 32 derinlik) çözüp önek turlarını oluşturur.
 */
export async function resolveForkAncestorPrefixTurns(
  conversationId: string,
  deps: ForkAncestorHydrationDeps
): Promise<PrefixTranscriptTurn[]> {
  return resolveRecursive(conversationId, deps, new Set<string>(), 0);
}

const SUMMARY_MARKER_RE = /(?:^|\n\n)(Kullanıcı:|Ajan \(son yanıt\):)\n/g;
const SUMMARY_FOOTER_RE = /\n\nDevir özeti sonu\.[\s\S]*$/;
const SUMMARY_FILES_RE = /\n\nDokunulan dosyalar:\n[\s\S]*$/;

/**
 * Son çare kurtarma: kaynak sohbet ve tüm önbellekler silinmiş olsa bile `HandoffRecord.context`
 * içindeki `[Devir özeti]` metninden salt-okunur ön-geçmiş turlarını geri kurar.
 */
export function buildFallbackPrefixTurnsFromSummary(record: HandoffRecord): PrefixTranscriptTurn[] {
  const rawContext = record.context?.trim();
  if (!rawContext) return [];
  const body = rawContext
    .replace(SUMMARY_FOOTER_RE, '')
    .replace(SUMMARY_FILES_RE, '')
    .trim();

  const matches = [...body.matchAll(SUMMARY_MARKER_RE)];
  if (matches.length === 0) return [];

  const entries: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!;
    const label = match[1];
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? body.length) : body.length;
    const text = body.slice(start, end).trim();
    if (!text) continue;
    entries.push({
      role: label === 'Kullanıcı:' ? 'user' : 'assistant',
      text,
    });
  }
  if (entries.length === 0) return [];

  const turns: PrefixTranscriptTurn[] = [];
  let cursor = 0;
  for (const entry of entries) {
    const prev = turns[turns.length - 1];
    if (entry.role === 'assistant' && prev && prev.initiator === 'user') {
      const msgIdx = prev.items.length;
      const nextItems: ChatItem[] = [
        ...prev.items,
        {
          kind: 'message',
          id: `fork:summary:i:${turns.length - 1}:${msgIdx}`,
          seq: msgIdx,
          role: 'assistant',
          text: entry.text,
        },
      ];
      turns[turns.length - 1] = { ...prev, items: nextItems };
      continue;
    }
    const turnIdx = turns.length;
    turns.push({
      id: `fork:summary:t:${turnIdx}`,
      seq: -1_000_000 + cursor++,
      initiator: entry.role === 'assistant' ? 'agent' : 'user',
      items: [
        {
          kind: 'message',
          id: `fork:summary:i:${turnIdx}:0`,
          seq: 0,
          role: entry.role,
          text: entry.text,
        },
      ],
    });
  }

  if (record.mode === 'inline-handoff' && record.chain && record.chain.length > 0) {
    const lastSeg = record.chain[record.chain.length - 1]!;
    turns.push({
      id: `handoff-divider:summary:${lastSeg.conversationId}`,
      seq: -1_000_000 + cursor++,
      initiator: 'agent',
      items: [
        {
          kind: 'handoff-divider',
          id: `handoff-divider-item:summary:${lastSeg.conversationId}`,
          fromProviderId: lastSeg.fromProviderId,
          fromLabel: lastSeg.fromModelLabel,
          toProviderId: lastSeg.toProviderId,
          toLabel: lastSeg.toModelLabel,
        },
      ],
    });
  }

  return turns;
}
