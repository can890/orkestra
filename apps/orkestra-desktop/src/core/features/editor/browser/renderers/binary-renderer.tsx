import type { HostFileRef } from '@orkestra/core/primitives/path/api';
import { Button } from '@orkestra/ui/react/primitives';
import { FileQuestion } from 'lucide-react';
import {
  getRevealInFolderLabel,
  openWithOS,
  revealInOS,
} from '@core/features/workbench/api/browser/open-with-os';

interface BinaryRendererProps {
  file: { path: string; ref?: HostFileRef | null };
}

/** Shown for binary or otherwise unsupported files. */
export function BinaryRenderer({ file }: BinaryRendererProps) {
  const fileName = file.path.split(/[\\/]/).pop() ?? file.path;
  const dot = fileName.lastIndexOf('.');
  const ext = dot > 0 ? fileName.slice(dot + 1).toUpperCase() : undefined;
  const localRef = file.ref?.host.type === 'local' ? file.ref : null;

  return (
    <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-3">
      <FileQuestion className="h-10 w-10 opacity-30" />
      <div className="text-center">
        <p className="text-sm font-medium">{fileName}</p>
        {ext && <p className="mt-0.5 text-xs opacity-50">{ext} file</p>}
        <p className="mt-1 text-xs opacity-70">Binary file — no preview available</p>
      </div>
      {localRef && (
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void revealInOS(localRef)}>
            {getRevealInFolderLabel()}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void openWithOS(localRef)}>
            Open in default app
          </Button>
        </div>
      )}
    </div>
  );
}
