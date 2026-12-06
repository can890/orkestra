import { Button, Input, toast } from '@orkestra/ui/react/primitives';
import { ChevronDown, ChevronUp, GitBranch, GitMerge, MessageSquare, Send } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import type {
  OrchestraBoardMessage,
  OrchestraSession,
} from '@core/features/orchestra/api/orchestra';

/**
 * Klasik Orkestra (çok ajanlı) oturumlarında izole işçi dallarını tek tıkla birleştirmeyi ve
 * ortak koordinasyon mesaj panosunu canlı izlemeyi sağlayan kompakt şerit.
 * Ajan Takımı (Blueprint) oturumları doğal sohbet akışını bozmamak için bu şeridi göstermez.
 */
export function OrchestraSwarmPanel({
  conversationId,
  refreshKey = 0,
}: {
  conversationId: string;
  refreshKey?: number;
}) {
  const [session, setSession] = useState<OrchestraSession | null>(null);
  const [board, setBoard] = useState<OrchestraBoardMessage[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);
  const [mergingId, setMergingId] = useState<string | null>(null);
  const [mergingAll, setMergingAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const client = await getConversationsClient();
      const info = await client.orchestra.get({ conversationId });
      setSession(info);
      if (info && !info.settings.teamBlueprint?.enabled) {
        const messages = await client.orchestra.board({ conversationId });
        setBoard(messages);
      } else {
        setBoard([]);
      }
    } catch {
      // Orkestra oturumu değilse sessizce gizle.
    }
  }, [conversationId]);

  useEffect(() => {
    setSession(null);
    setBoard([]);
    setExpanded(false);
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    if (!session || session.settings.teamBlueprint?.enabled) return;
    const id = window.setInterval(() => {
      void refresh();
    }, 5_000);
    return () => window.clearInterval(id);
  }, [session, refresh]);

  // Ajan Takımı (Blueprint) oturumlarında sohbet üstü ek panel açılmaz; doğal akış korunur.
  if (!session || session.settings.teamBlueprint?.enabled) return null;

  const isolatedWorkers = session.workers.filter((w) => Boolean(w.branchName));
  const pendingMergeCount = isolatedWorkers.filter(
    (w) => w.mergeStatus !== 'merged' && w.mergeStatus !== 'cleaned'
  ).length;

  const handleMergeWorker = async (workerId: string, title: string) => {
    setMergingId(workerId);
    try {
      const client = await getConversationsClient();
      const res = await client.orchestra.mergeWorker({
        conversationId,
        workerId,
        cleanup: true,
      });
      if (res.ok && res.merged) {
        toast.success(`${title}: ${res.message}`);
      } else {
        toast.warning(`${title}: ${res.message}`);
      }
      await refresh();
    } catch (error) {
      toast.error('İşçi dalı birleştirilemedi', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setMergingId(null);
    }
  };

  const handleMergeAll = async () => {
    if (mergingAll || pendingMergeCount === 0) return;
    setMergingAll(true);
    try {
      const client = await getConversationsClient();
      const res = await client.orchestra.mergeAllWorkers({
        conversationId,
        cleanup: true,
      });
      if (res.ok && res.failedCount === 0) {
        toast.success(res.message);
      } else {
        toast.warning(res.message);
      }
      await refresh();
    } catch (error) {
      toast.error('Dallar birleştirilemedi', {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setMergingAll(false);
    }
  };

  const handlePostBoard = async () => {
    const text = draft.trim();
    if (!text || posting) return;
    setPosting(true);
    try {
      const client = await getConversationsClient();
      await client.orchestra.postBoard({
        conversationId,
        author: 'Kullanıcı',
        kind: 'update',
        text,
      });
      setDraft('');
      await refresh();
    } catch {
      toast.error('Panoya mesaj eklenemedi');
    } finally {
      setPosting(false);
    }
  };

  return (
    <div className="mx-3 mb-1.5 flex flex-col gap-1.5 rounded-md border border-violet-500/30 bg-violet-500/[0.08] px-2.5 py-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-foreground"
        >
          <GitBranch className="size-3.5 shrink-0 text-violet-400" aria-hidden="true" />
          <span className="font-medium">Orkestra Takımı</span>
          <span className="truncate text-[11px] text-foreground-muted">
            {session.settings.isolateWorktrees ? 'İzole çalışma kopyaları açık' : 'Ortak klasör'}
            {isolatedWorkers.length > 0 ? ` · ${isolatedWorkers.length} dal` : ''}
            {pendingMergeCount > 0 ? ` (${pendingMergeCount} birleştirme bekliyor)` : ''}
            {board.length > 0 ? ` · ${board.length} pano notu` : ''}
          </span>
        </button>
        {pendingMergeCount > 0 && (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={mergingAll || mergingId !== null}
            onClick={() => void handleMergeAll()}
          >
            <GitMerge className="size-3" aria-hidden="true" />
            {mergingAll ? 'Birleştiriliyor…' : `Tümünü birleştir (${pendingMergeCount})`}
          </Button>
        )}
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-label={expanded ? 'Orkestra panosunu daralt' : 'Orkestra panosunu aç'}
          className="cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
        >
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
        </button>
      </div>

      {expanded && (
        <div className="flex flex-col gap-2 border-t border-violet-500/20 pt-2">
          {isolatedWorkers.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-foreground-muted">
                İzole işçi dalları
              </div>
              {isolatedWorkers.map((worker) => {
                const isMerged =
                  worker.mergeStatus === 'merged' || worker.mergeStatus === 'cleaned';
                const isConflict = worker.mergeStatus === 'conflict';
                return (
                  <div
                    key={worker.workerId}
                    className="flex items-center justify-between gap-2 rounded bg-background/50 px-2 py-1 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">{worker.title}</div>
                      <div className="truncate font-mono text-[10px] text-foreground-muted">
                        {worker.branchName}
                        {isMerged ? ' · Birleştirildi' : isConflict ? ' · Çakışma var' : ''}
                      </div>
                    </div>
                    {!isMerged && (
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={mergingAll || mergingId === worker.workerId}
                        onClick={() => void handleMergeWorker(worker.workerId, worker.title)}
                      >
                        <GitMerge className="size-3" aria-hidden="true" />
                        {mergingId === worker.workerId ? 'Birleştiriliyor…' : 'Birleştir'}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground-muted">
              <MessageSquare className="size-3" aria-hidden="true" />
              <span>Ortak mesaj panosu</span>
            </div>
            {board.length === 0 ? (
              <div className="text-[11px] text-foreground-muted">
                Henüz pano notu yok. Şef ve işçiler birbirleriyle burada haberleşir.
              </div>
            ) : (
              <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                {board.slice(-15).map((msg) => (
                  <div
                    key={msg.id}
                    className="rounded bg-background/50 px-2 py-1 text-[11px] leading-snug"
                  >
                    <span className="font-semibold text-violet-300">{msg.author}</span>
                    {msg.to ? (
                      <span className="text-foreground-muted"> → {msg.to}</span>
                    ) : null}
                    <span className="text-foreground-muted">: </span>
                    <span className="text-foreground">{msg.text}</span>
                  </div>
                ))}
              </div>
            )}
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void handlePostBoard();
              }}
            >
              <Input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Ortak panoya not bırak…"
                className="h-7 flex-1 text-xs"
                disabled={posting}
              />
              <Button type="submit" size="xs" variant="secondary" disabled={posting || !draft.trim()}>
                <Send className="size-3" aria-hidden="true" />
                Gönder
              </Button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
