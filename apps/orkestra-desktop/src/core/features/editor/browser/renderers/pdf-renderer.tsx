import { Button, Spinner } from '@orkestra/ui/react/primitives';
import { ExternalLink } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { openMediaStreamUrl, readBinaryFile } from '@core/features/files/api/browser/file-content';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';
import { formatPreviewBytes } from './utils';

export const PdfRenderer = observer(function PdfRenderer({ tab }: { tab: FileTabResource }) {
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'ready'; src: string; sizeBytes: number }
    | { kind: 'error'; message: string }
  >({ kind: 'loading' });
  const ref = tab.ref;

  useEffect(() => {
    if (!ref) {
      setState({ kind: 'error', message: 'Dosya referansı bulunamadı.' });
      return;
    }
    let cancelled = false;
    let disposeSource: (() => void) | null = null;
    const controller = new AbortController();
    setState({ kind: 'loading' });

    const load = async () => {
      // Birincil yol: orkestra-media:// akışı (bellek kopyası yok, Range/206 destekli, boyut sınırı yok).
      try {
        const streamed = await openMediaStreamUrl(ref, controller.signal);
        if (cancelled) {
          if (streamed.success) streamed.data.dispose();
          return;
        }
        if (streamed.success) {
          disposeSource = streamed.data.dispose;
          setState({ kind: 'ready', src: streamed.data.url, sizeBytes: streamed.data.size });
          return;
        }
        if (streamed.error.type === 'not-found') {
          setState({ kind: 'error', message: 'PDF dosyası bulunamadı.' });
          return;
        }
      } catch {
        if (cancelled) return;
      }

      // Yedek yol: akış servisi kapalıysa veya yol politikasına takıldıysa dosyayı sınırsız akıtıp Blob URL üret.
      const result = await readBinaryFile(ref, controller.signal);
      if (cancelled) return;
      if (!result.success) {
        setState({ kind: 'error', message: 'PDF dosyası okunamadı.' });
        return;
      }
      const blob = new Blob([result.data.bytes], { type: 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      disposeSource = () => URL.revokeObjectURL(blobUrl);
      setState({ kind: 'ready', src: blobUrl, sizeBytes: result.data.size });
    };

    void load().catch((error: unknown) => {
      if (!cancelled) {
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : 'PDF yüklenemedi.',
        });
      }
    });

    return () => {
      cancelled = true;
      controller.abort();
      disposeSource?.();
    };
  }, [ref]);

  if (state.kind === 'loading') {
    return (
      <div className="flex h-full items-center justify-center bg-(--em-surface)">
        <Spinner size="sm" />
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-(--em-surface) p-6 text-center text-xs text-foreground-muted">
        <span>{state.message}</span>
        {ref && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void getHostClient().then((c) => c.openPath({ ref }))}
            className="gap-1.5"
          >
            <ExternalLink className="size-3.5" />
            Dışarıda Aç
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-(--em-surface)">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5 text-xs text-foreground-muted">
        <span>PDF Önizleme ({formatPreviewBytes(state.sizeBytes)})</span>
        {ref && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void getHostClient().then((c) => c.openPath({ ref }))}
            className="h-6 gap-1 px-2 text-xs"
          >
            <ExternalLink className="size-3" />
            Varsayılan Uygulamada Aç
          </Button>
        )}
      </div>
      <iframe
        title={tab.path}
        src={state.src}
        className="min-h-0 w-full flex-1 border-0 bg-background-1"
      />
    </div>
  );
});
