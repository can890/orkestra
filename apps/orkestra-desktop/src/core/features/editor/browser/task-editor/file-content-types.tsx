/**
 * FILE_CONTENT_TYPES — single source of truth for file rendering capabilities.
 *
 * Each entry declares:
 *   editable  — true when the file has a Monaco source view (text/csv/markdown/html/svg)
 *   Preview   — present when the file has a rendered preview component
 *
 * The FileContent container derives showSource / showPreview / canToggle from these
 * two flags plus FileTabResource.viewMode. Load-time states (loading, errors,
 * orphaned) are not kinds: they come from the tab's OpenFileStore entry and render
 * as FileStatusPlaceholder above this map.
 */

import { Spinner } from '@orkestra/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useEffect, useState, type ComponentType } from 'react';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { HtmlRenderer } from '@core/features/editor/contributions/browser/renderers/html-renderer';
import { openMediaStreamUrl, readBinaryFile } from '@core/features/files/api/browser/file-content';
import { BinaryRenderer } from '../renderers/binary-renderer';
import { CsvRenderer } from '../renderers/csv-renderer';
import { FontRenderer } from '../renderers/font-renderer';
import { ImageRenderer } from '../renderers/image-renderer';
import { MarkdownEditorRenderer } from '../renderers/markdown-renderer';
import { MermaidEditorRenderer } from '../renderers/mermaid-renderer';
import { NotebookRenderer } from '../renderers/notebook-renderer';
import { OfficeRenderer } from '../renderers/office-renderer';
import { PdfRenderer } from '../renderers/pdf-renderer';
import { SvgRenderer } from '../renderers/svg-renderer';
import type { ManagedFileKind } from '../renderers/types';

export interface FileContentTypeDef {
  /** True when the file type supports Monaco source editing. */
  editable: boolean;
  /** Present when the file type has a rendered preview component. */
  Preview?: ComponentType<{ tab: FileTabResource }>;
}

// Stable wrapper components so React never sees a new reference on re-render.

function CsvPreview({ tab }: { tab: FileTabResource }) {
  return <CsvRenderer tab={tab} />;
}

function MarkdownPreview({ tab }: { tab: FileTabResource }) {
  return <MarkdownEditorRenderer tab={tab} />;
}

function HtmlPreview({ tab }: { tab: FileTabResource }) {
  return <HtmlRenderer tab={tab} />;
}

function SvgPreview({ tab }: { tab: FileTabResource }) {
  return <SvgRenderer tab={tab} />;
}

/**
 * Raster images bypass the text-content stack: the preview streams directly via
 * `orkestra-media://` with zero memory copy or size limit, falling back to an
 * unlimited Blob URL read when the media stream service is unavailable.
 */
const ImagePreview = observer(function ImagePreview({ tab }: { tab: FileTabResource }) {
  const [state, setState] = useState<
    { kind: 'loading' } | { kind: 'ready'; src: string } | { kind: 'error' }
  >({ kind: 'loading' });
  const ref = tab.ref;

  useEffect(() => {
    if (!ref) {
      setState({ kind: 'error' });
      return;
    }
    let cancelled = false;
    let disposeSource: (() => void) | null = null;
    const controller = new AbortController();
    setState({ kind: 'loading' });

    const load = async () => {
      try {
        const streamed = await openMediaStreamUrl(ref, controller.signal);
        if (cancelled) {
          if (streamed.success) streamed.data.dispose();
          return;
        }
        if (streamed.success) {
          disposeSource = streamed.data.dispose;
          setState({ kind: 'ready', src: streamed.data.url });
          return;
        }
        if (streamed.error.type === 'not-found') {
          setState({ kind: 'error' });
          return;
        }
      } catch {
        if (cancelled) return;
      }

      const result = await readBinaryFile(ref, controller.signal);
      if (cancelled) return;
      if (result.success) {
        const blobUrl = URL.createObjectURL(
          new Blob([result.data.bytes], { type: result.data.mimeType })
        );
        disposeSource = () => URL.revokeObjectURL(blobUrl);
        setState({ kind: 'ready', src: blobUrl });
      } else {
        setState({ kind: 'error' });
      }
    };

    void load().catch(() => {
      if (!cancelled) setState({ kind: 'error' });
    });
    return () => {
      cancelled = true;
      controller.abort();
      disposeSource?.();
    };
  }, [ref]);

  if (state.kind === 'loading') {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="sm" />
      </div>
    );
  }
  if (state.kind === 'error') {
    return (
      <div className="flex h-full items-center justify-center text-xs text-foreground-passive">
        Could not load image
      </div>
    );
  }
  return <ImageRenderer file={{ path: tab.path, content: state.src }} />;
});

function BinaryPreview({ tab }: { tab: FileTabResource }) {
  return <BinaryRenderer file={tab} />;
}

function MermaidPreview({ tab }: { tab: FileTabResource }) {
  return <MermaidEditorRenderer tab={tab} />;
}

function NotebookPreview({ tab }: { tab: FileTabResource }) {
  return <NotebookRenderer tab={tab} />;
}

function PdfPreview({ tab }: { tab: FileTabResource }) {
  return <PdfRenderer tab={tab} />;
}

function FontPreview({ tab }: { tab: FileTabResource }) {
  return <FontRenderer tab={tab} />;
}

function OfficePreview({ tab }: { tab: FileTabResource }) {
  return <OfficeRenderer tab={tab} />;
}

export const FILE_CONTENT_TYPES: Record<
  Exclude<ManagedFileKind, 'too-large'>,
  FileContentTypeDef
> = {
  text: { editable: true },
  csv: { editable: true, Preview: CsvPreview },
  markdown: { editable: true, Preview: MarkdownPreview },
  mermaid: { editable: true, Preview: MermaidPreview },
  notebook: { editable: true, Preview: NotebookPreview },
  html: { editable: true, Preview: HtmlPreview },
  svg: { editable: true, Preview: SvgPreview },
  image: { editable: false, Preview: ImagePreview },
  pdf: { editable: false, Preview: PdfPreview },
  font: { editable: false, Preview: FontPreview },
  office: { editable: false, Preview: OfficePreview },
  binary: { editable: false, Preview: BinaryPreview },
};
