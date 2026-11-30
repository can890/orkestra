import { Markdown } from '@orkestra/ui/react/components';
import { Button, toast } from '@orkestra/ui/react/primitives';
import { MessageSquarePlus, Send, Trash2, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { injectIntoActiveChatDraft } from '@core/features/conversations/api/browser/active-chat-draft-bus';
import {
  formatMarkdownCommentsForAgent,
  splitMarkdownIntoBlocks,
  type MarkdownBlock,
  type MarkdownBlockComment,
} from '@core/features/editor/api/browser/renderers/markdown-blocks';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { readImageFile } from '@core/features/files/api/browser/file-content';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { useMarkdownLinkOpener } from '@core/primitives/external-links/browser';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';

interface MarkdownEditorRendererProps {
  tab: FileTabResource;
}

/** Sekme geçişlerinde ve yenilemede belge yorumlarını korumak için dosya yolu bazlı depo. */
const MARKDOWN_COMMENTS_STORAGE_KEY = 'sovra:markdown-comments:v1';
const markdownCommentsByPath = new Map<string, MarkdownBlockComment[]>();
let commentsLoadedFromStorage = false;

function ensureCommentsHydrated(): void {
  if (commentsLoadedFromStorage || typeof window === 'undefined') return;
  commentsLoadedFromStorage = true;
  try {
    const raw = window.localStorage.getItem(MARKDOWN_COMMENTS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, MarkdownBlockComment[]>;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [path, items] of Object.entries(parsed)) {
      if (Array.isArray(items) && items.length > 0) {
        markdownCommentsByPath.set(path, items);
      }
    }
  } catch {
    // Bozuk depolama kaydı sessizce yok sayılır.
  }
}

function persistCommentsToStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    const snapshot: Record<string, MarkdownBlockComment[]> = {};
    for (const [path, items] of markdownCommentsByPath.entries()) {
      if (items.length > 0) snapshot[path] = items;
    }
    window.localStorage.setItem(MARKDOWN_COMMENTS_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Kota dolu veya kapalıysa bellekte kalmaya devam eder.
  }
}

function lineBadgeText(startLine: number, endLine: number): string {
  return startLine === endLine ? `S${startLine}` : `S${startLine}–${endLine}`;
}

/**
 * Renders a markdown file as a formatted preview with inline block-level review comments
 * that can be sent directly to the active chat conversation.
 */
export const MarkdownEditorRenderer = observer(function MarkdownEditorRenderer({
  tab,
}: MarkdownEditorRendererProps) {
  const workspace = useWorkspace();
  const workspacePath = workspace.path;
  const { pane } = usePaneContext();

  // Reading bufferVersion creates a MobX tracking dependency so this observer
  // component re-renders whenever the buffer content changes or is first populated.
  void tab.bufferVersion;
  const content = tab.bufferText();

  const blocks = useMemo(() => splitMarkdownIntoBlocks(content), [content]);
  const [comments, setComments] = useState<MarkdownBlockComment[]>(() => {
    ensureCommentsHydrated();
    return markdownCommentsByPath.get(tab.path) ?? [];
  });
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null);
  const [draftBody, setDraftBody] = useState('');

  useEffect(() => {
    ensureCommentsHydrated();
    setComments(markdownCommentsByPath.get(tab.path) ?? []);
    setActiveBlockId(null);
    setDraftBody('');
  }, [tab.path]);

  const updateComments = useCallback(
    (updater: (prev: MarkdownBlockComment[]) => MarkdownBlockComment[]) => {
      setComments((prev) => {
        const next = updater(prev);
        if (next.length === 0) {
          markdownCommentsByPath.delete(tab.path);
        } else {
          markdownCommentsByPath.set(tab.path, next);
        }
        persistCommentsToStorage();
        return next;
      });
    },
    [tab.path]
  );

  const handleSaveComment = useCallback(
    (block: MarkdownBlock) => {
      const body = draftBody.trim();
      if (!body) return;
      const entry: MarkdownBlockComment = {
        id: `doc-comment-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        blockId: block.id,
        startLine: block.startLine,
        endLine: block.endLine,
        excerpt: block.excerpt,
        body,
        createdAt: Date.now(),
      };
      updateComments((prev) => [...prev, entry]);
      setDraftBody('');
      setActiveBlockId(null);
    },
    [draftBody, updateComments]
  );

  const handleDeleteComment = useCallback(
    (id: string) => {
      updateComments((prev) => prev.filter((item) => item.id !== id));
    },
    [updateComments]
  );

  const handleSendCommentsToChat = useCallback(async () => {
    const formatted = formatMarkdownCommentsForAgent(tab.path, comments);
    if (!formatted) return;
    const sent = await injectIntoActiveChatDraft({ text: formatted });
    if (sent) {
      updateComments(() => []);
      toast.success('Belge yorumları aktif sohbet taslağına eklendi');
    } else {
      try {
        await navigator.clipboard.writeText(formatted);
        toast('Aktif sohbet bulunamadı — yorumlar panoya kopyalandı');
      } catch {
        toast.warning('Aktif sohbet bulunamadı');
      }
    }
  }, [comments, tab.path, updateComments]);

  const resolveImage = useCallback(
    async (src: string): Promise<string | null> => {
      const imagePath = resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: tab.path,
        resourcePath: src,
      });
      if (!imagePath) return null;
      const result = await readImageFile(
        hostFileRefFromNativePath(imagePath, workspace.sshConnectionId)
      );
      return result.success && !result.data.truncated ? result.data.dataUrl : null;
    },
    [workspace.sshConnectionId, workspacePath, tab.path]
  );

  const openWorkspaceLink = useCallback(
    (href: string): boolean => {
      const target = resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: tab.path,
        resourcePath: href,
      });
      if (!target) return false;
      pane.open('file', { path: target }, { preview: false });
      return true;
    },
    [workspacePath, tab.path, pane]
  );

  const openLink = useMarkdownLinkOpener(openWorkspaceLink);

  const { commentsByBlockId, orphanComments } = useMemo(() => {
    const byBlock = new Map<string, MarkdownBlockComment[]>();
    const orphans: MarkdownBlockComment[] = [];
    for (const item of comments) {
      const target =
        blocks.find((block) => block.id === item.blockId) ??
        blocks.find(
          (block) => item.startLine >= block.startLine && item.startLine <= block.endLine
        );
      if (target) {
        const list = byBlock.get(target.id) ?? [];
        list.push(item);
        byBlock.set(target.id, list);
      } else {
        orphans.push(item);
      }
    }
    return { commentsByBlockId: byBlock, orphanComments: orphans };
  }, [blocks, comments]);

  const commentsForBlock = useCallback(
    (block: MarkdownBlock) => commentsByBlockId.get(block.id) ?? [],
    [commentsByBlockId]
  );

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-(--em-surface)">
      {comments.length > 0 && (
        <div className="z-10 flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs">
          <div className="flex items-center gap-2 font-medium text-amber-100">
            <MessageSquarePlus className="size-3.5 text-amber-400" aria-hidden="true" />
            <span>{comments.length} belge yorumu hazır</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => updateComments(() => [])}
            >
              Temizle
            </Button>
            <Button
              type="button"
              variant="primary"
              size="xs"
              onClick={() => void handleSendCommentsToChat()}
            >
              <Send className="size-3" aria-hidden="true" />
              Sohbete Gönder
            </Button>
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {blocks.length === 0 ? (
          <Markdown
            content={content}
            variant="full"
            className="w-full max-w-3xl px-8 py-8"
            resolveImage={resolveImage}
            onOpenLink={openLink}
          />
        ) : (
          <div className="w-full max-w-3xl space-y-2 px-8 py-8">
            {blocks.map((block) => {
              const blockComments = commentsForBlock(block);
              const isCommenting = activeBlockId === block.id;
              return (
                <div
                  key={block.id}
                  className={`group/mdblock relative rounded-lg px-2 py-1 transition-colors ${
                    blockComments.length > 0
                      ? 'border border-amber-500/30 bg-amber-500/[0.04]'
                      : isCommenting
                        ? 'border border-sky-500/35 bg-sky-500/[0.04]'
                        : 'border border-transparent hover:border-border/50 hover:bg-foreground/[0.02]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActiveBlockId(isCommenting ? null : block.id);
                      setDraftBody('');
                    }}
                    title="Bu bölüme yorum bırak"
                    aria-label={`Bu bölüme yorum bırak (${lineBadgeText(block.startLine, block.endLine)})`}
                    className={`absolute top-1.5 right-1.5 z-10 inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-(--em-surface) px-1.5 py-0.5 text-[10.5px] text-foreground-muted shadow-xs transition-opacity hover:border-sky-400/50 hover:text-foreground ${
                      isCommenting || blockComments.length > 0
                        ? 'opacity-100'
                        : 'opacity-0 group-hover/mdblock:opacity-100 focus:opacity-100'
                    }`}
                  >
                    <MessageSquarePlus className="size-3" aria-hidden="true" />
                    <span>Yorum</span>
                    <span className="text-[9.5px] opacity-70 tabular-nums">
                      {lineBadgeText(block.startLine, block.endLine)}
                    </span>
                  </button>

                  <Markdown
                    content={block.markdown}
                    variant="full"
                    className="w-full"
                    resolveImage={resolveImage}
                    onOpenLink={openLink}
                  />

                  {blockComments.length > 0 && (
                    <div className="mt-2 flex flex-col gap-1.5 border-t border-amber-500/20 pt-2">
                      {blockComments.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-start justify-between gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-xs text-foreground"
                        >
                          <div className="min-w-0 flex-1 whitespace-pre-wrap leading-relaxed">
                            {item.body}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleDeleteComment(item.id)}
                            aria-label="Yorumu sil"
                            title="Yorumu sil"
                            className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
                          >
                            <Trash2 className="size-3" aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {isCommenting && (
                    <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-sky-500/35 bg-background/90 p-2">
                      <textarea
                        value={draftBody}
                        onChange={(event) => setDraftBody(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.preventDefault();
                            setActiveBlockId(null);
                            setDraftBody('');
                          } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                            event.preventDefault();
                            handleSaveComment(block);
                          }
                        }}
                        rows={2}
                        autoFocus
                        placeholder="Bu bölüm için notunuzu yazın… (⌘+Enter ile kaydet)"
                        className="w-full resize-none rounded border border-border/70 bg-(--em-surface) px-2 py-1.5 text-xs text-foreground outline-none focus:border-sky-400/60"
                      />
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setActiveBlockId(null);
                            setDraftBody('');
                          }}
                        >
                          <X className="size-3" aria-hidden="true" />
                          İptal
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="xs"
                          disabled={!draftBody.trim()}
                          onClick={() => handleSaveComment(block)}
                        >
                          Yorum Ekle
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            {orphanComments.length > 0 && (
              <div className="mt-4 space-y-1.5 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3 text-xs">
                <div className="font-medium text-amber-200">
                  Taşınmış veya satırı değişmiş belge yorumları ({orphanComments.length})
                </div>
                {orphanComments.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-start justify-between gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-foreground"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[10.5px] text-foreground-muted">
                        {lineBadgeText(item.startLine, item.endLine)} · {item.excerpt}
                      </div>
                      <div className="whitespace-pre-wrap leading-relaxed">{item.body}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteComment(item.id)}
                      aria-label="Yorumu sil"
                      title="Yorumu sil"
                      className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/10 hover:text-foreground"
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
