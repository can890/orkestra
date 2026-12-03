import { X } from 'lucide-react';
import { cn } from '@core/primitives/styling/browser/cn';

export function TabCloseButton({
  onClose,
  ariaLabel,
  statusIndicator,
  visible = false,
}: {
  onClose: () => void;
  ariaLabel: string;
  statusIndicator?: React.ReactNode;
  visible?: boolean;
}) {
  return (
    <div className="relative flex size-5 shrink-0 items-center justify-center">
      {statusIndicator}
      <button
        type="button"
        className={cn(
          'absolute inset-0 flex items-center justify-center rounded-md text-foreground-muted transition-opacity hover:bg-background-2 hover:text-foreground',
          visible
            ? 'opacity-65 hover:opacity-100'
            : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'
        )}
        onPointerDown={(e) => {
          e.stopPropagation();
        }}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        aria-label={ariaLabel}
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
