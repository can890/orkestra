import { artifactKind, artifactReferences } from '@orkestra/chat-ui';
import { reaction, runInAction } from 'mobx';
import { useEffect } from 'react';
import { createTranscriptArtifactExists } from '@core/features/conversations/api/browser/chat/transcript-artifact-commands';
// TODO(conversations-extraction): Inject task editor/file-opening behavior into ACP chat.
import { openFileInTaskEditor } from '@core/features/editor/api/browser/open-file-in-file-editor';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { log } from '@core/primitives/logging/browser/logger';
import { adjacentPane } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-tree';
import {
  documentAutoOpenLedger,
  documentToAutoOpen,
  latestTurn,
  type AutoOpenTurn,
  type DocumentLink,
} from './document-auto-open';
import { classifyTranscriptLink } from './transcript-file-commands';

/** ACP sohbet deposunun bu kancanın ihtiyaç duyduğu yapısal alt kümesi. */
export type DocumentAutoOpenSource = {
  readonly projectId: string;
  readonly taskId: string;
  readonly conversationId: string;
  readonly affordances: { readonly isWorking: boolean };
  readonly chatState: {
    readonly transcript: {
      readonly state: {
        readonly displayTurns: readonly AutoOpenTurn[];
        readonly activeTurnSnapshot: AutoOpenTurn | null;
      };
    };
  };
};

/** Tur kapanışından sonra son parçaların geçmişe işlenmesi için kısa bekleme (sesli yanıtla aynı). */
const SETTLE_DELAY_MS = 350;

function documentLinksIn(text: string): DocumentLink[] {
  return artifactReferences(text).filter((artifact) => artifactKind(artifact) === 'document');
}

/**
 * Bir tur bittiğinde, ajanın son mesajlarında bağlantısını verdiği belgeyi sohbetin sağındaki
 * bölmede (Markdown ise okunur önizlemeyle) açar; Claude uygulamasındaki yan panel gibi.
 *
 * - Yalnız canlı biten turlar: geçmiş yüklenirken ya da sohbet yeniden açılırken hiçbir şey açılmaz.
 * - Tur başına en çok bir belge, bir kez.
 * - Yalnız sohbetin bölmesi etkinken; açtıktan sonra etkinlik sohbette kalır (yazılan mesaj kesilmez).
 * - Dosya ana makinede yoksa açılmaz.
 */
export function useDocumentAutoOpen(
  source: DocumentAutoOpenSource | null,
  chatPaneId: string,
  enabled: boolean
): void {
  useEffect(() => {
    if (!source || !enabled) return;
    const { projectId, taskId, conversationId } = source;
    const exists = createTranscriptArtifactExists({ projectId, taskId });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const chatPaneIsActive = () =>
      getTaskComposition(projectId, taskId)?.paneLayout.activePaneId === chatPaneId;

    const openBeside = (path: string) => {
      const layout = getTaskComposition(projectId, taskId)?.paneLayout;
      if (!layout || layout.activePaneId !== chatPaneId) return;
      // Sağda bölme yoksa ve yenisi açılamıyorsa (bölme sınırı) `right` hedefi sohbetin kendi
      // bölmesine düşer ve belge sohbeti örterdi: o durumda kendiliğinden açma.
      if (!adjacentPane(layout.layout, chatPaneId, 'right') && !layout.canInsertPane) return;
      // Sağa açmak sağdaki bölmeyi etkin yapar; aynı işlemde sohbete geri ver.
      runInAction(() => {
        void openFileInTaskEditor(projectId, taskId, path, { target: 'right', reveal: false });
        if (layout.activePaneId !== chatPaneId) layout.setActiveGroup(chatPaneId);
      });
    };

    const handleTurnEnd = async () => {
      const { displayTurns, activeTurnSnapshot } = source.chatState.transcript.state;
      const turn = latestTurn(displayTurns, activeTurnSnapshot);
      const document = documentToAutoOpen(turn, documentLinksIn);
      if (!turn || !document) return;
      if (!chatPaneIsActive()) return;
      if (!documentAutoOpenLedger.claim(conversationId, turn.id)) return;
      const target = classifyTranscriptLink(document.uri);
      if (target.kind !== 'workspace-file') return;
      if (!(await exists(document, { signal: controller.signal }))) return;
      if (controller.signal.aborted) return;
      openBeside(target.path);
    };

    const dispose = reaction(
      () => source.affordances.isWorking,
      (working, wasWorking) => {
        if (working || !wasWorking) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          handleTurnEnd().catch((error: unknown) => {
            if (!controller.signal.aborted) log.warn('[document-auto-open] failed', error);
          });
        }, SETTLE_DELAY_MS);
      }
    );

    return () => {
      dispose();
      if (timer) clearTimeout(timer);
      controller.abort();
    };
  }, [source, chatPaneId, enabled]);
}
