import { Button, Input, Popover } from '@orkestra/ui/react/primitives';
import { FolderOpen, FolderPlus, Plus, X } from 'lucide-react';
import { useState } from 'react';
import {
  extraDirDisplayName,
  MAX_EXTRA_DIRS_PER_CONVERSATION,
} from '@core/features/conversations/api/extra-dirs';

export interface ExtraDirsPopoverProps {
  dirs: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  isRemote?: boolean;
  onPickLocalDir: () => Promise<void>;
  onAddPath: (rawPath: string) => Promise<boolean>;
  onRemoveDir: (dirPath: string) => Promise<void>;
}

/**
 * Tek sohbete birden fazla proje veya not klasörü bağlamayı sağlayan araç çubuğu açılır penceresi.
 */
export function ExtraDirsPopover({
  dirs,
  open,
  onOpenChange,
  disabled,
  isRemote,
  onPickLocalDir,
  onAddPath,
  onRemoveDir,
}: ExtraDirsPopoverProps) {
  const [manualPath, setManualPath] = useState('');
  const [busy, setBusy] = useState(false);

  const handleManualSubmit = async () => {
    const trimmed = manualPath.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const ok = await onAddPath(trimmed);
      if (ok) setManualPath('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon={dirs.length === 0}
            disabled={disabled}
            aria-label="Ek klasör bağla (/add-dir)"
            title="Ek klasör bağla (/add-dir)"
          >
            <FolderPlus className="size-3.5" aria-hidden="true" />
            {dirs.length > 0 && (
              <span className="text-[11px] text-emerald-400 tabular-nums">{dirs.length}</span>
            )}
          </Button>
        }
      />
      <Popover.Content
        align="end"
        side="top"
        className="flex w-[340px] max-w-[85vw] flex-col gap-2.5 p-3 text-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="font-semibold text-foreground">Ek klasörler</div>
            <div className="text-[11px] text-foreground-muted">
              Ajan bu sohbette ana projenin yanında bu klasörlere de erişebilir.
            </div>
          </div>
          <span className="shrink-0 text-[10px] text-foreground-muted tabular-nums">
            {dirs.length}/{MAX_EXTRA_DIRS_PER_CONVERSATION}
          </span>
        </div>

        {dirs.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-2.5 py-2 text-[11px] text-foreground-muted">
            Henüz ek klasör yok. Klasör seçebilir veya /add-dir ile ekleyebilirsiniz.
          </div>
        ) : (
          <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
            {dirs.map((dir) => (
              <div
                key={dir}
                className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-foreground/[0.03] px-2 py-1.5"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <FolderOpen className="size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">
                      {extraDirDisplayName(dir)}
                    </div>
                    <div className="truncate text-[10px] text-foreground-muted" title={dir}>
                      {dir}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void onRemoveDir(dir)}
                  aria-label={`${extraDirDisplayName(dir)} klasörünü kaldır`}
                  title="Klasörü kaldır"
                  className="shrink-0 cursor-pointer rounded p-0.5 text-foreground-muted hover:bg-foreground/[0.08] hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
          {!isRemote && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={busy || dirs.length >= MAX_EXTRA_DIRS_PER_CONVERSATION}
              onClick={() => {
                setBusy(true);
                void onPickLocalDir().finally(() => setBusy(false));
              }}
              className="w-full justify-center"
            >
              <FolderPlus className="size-3.5" aria-hidden="true" />
              Klasör Seç…
            </Button>
          )}
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleManualSubmit();
            }}
          >
            <Input
              value={manualPath}
              onChange={(event) => setManualPath(event.target.value)}
              placeholder={isRemote ? '/uzak/klasor/yolu' : '/Users/... veya ~/klasor'}
              className="h-7 flex-1 text-xs"
              disabled={busy || dirs.length >= MAX_EXTRA_DIRS_PER_CONVERSATION}
            />
            <Button
              type="submit"
              variant="secondary"
              size="xs"
              icon
              disabled={busy || !manualPath.trim() || dirs.length >= MAX_EXTRA_DIRS_PER_CONVERSATION}
              aria-label="Klasör yolunu ekle"
              title="Ekle"
            >
              <Plus className="size-3.5" aria-hidden="true" />
            </Button>
          </form>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
