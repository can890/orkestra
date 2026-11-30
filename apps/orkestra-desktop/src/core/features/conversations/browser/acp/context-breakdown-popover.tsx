import { Button, Input, Popover } from '@orkestra/ui/react/primitives';
import { AlertTriangle, Gauge, Minimize2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import type { AcpChatStore } from './acp-chat-store';
import {
  COMPACT_FOCUS_PRESETS,
  computeContextBreakdown,
  formatTokensShort,
  type ContextSegmentKey,
} from './context-breakdown-model';

const SEGMENT_COLORS: Record<ContextSegmentKey, string> = {
  system: 'bg-violet-400',
  mcp: 'bg-amber-400',
  files: 'bg-sky-400',
  messages: 'bg-emerald-400',
  other: 'bg-zinc-400',
};

export interface ContextBreakdownPopoverProps {
  store: AcpChatStore;
  extraDirCount: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  compactDisabled?: boolean;
  onCompact: (focus?: string) => void;
}

/**
 * Bağlam penceresinin kategori bazlı token dökümünü ve hedefli `/compact <odak>` akışını sunar.
 */
export const ContextBreakdownPopover = observer(function ContextBreakdownPopover({
  store,
  extraDirCount,
  open,
  onOpenChange,
  compactDisabled,
  onCompact,
}: ContextBreakdownPopoverProps) {
  const [focus, setFocus] = useState('');

  const report = computeContextBreakdown({
    usage: store.usage
      ? { contextUsed: store.usage.contextUsed, contextSize: store.usage.contextSize }
      : null,
    turns: store.visibleTurns(),
    mcpServerCount: store.mcpServers.length,
    extraDirCount,
    pendingAttachmentCount: store.draftAttachments.length,
  });

  const handleRunCompact = (customFocus?: string) => {
    if (compactDisabled) return;
    const targetFocus = customFocus ?? focus;
    onCompact(targetFocus.trim() || undefined);
    setFocus('');
    onOpenChange(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon={!report.hasLiveUsage}
            aria-label="Bağlam dökümü ve sıkıştırma (/context)"
            title="Bağlam dökümü ve hedefli sıkıştırma (/context)"
          >
            <Minimize2 className="size-3.5" aria-hidden="true" />
            {report.hasLiveUsage && (
              <span
                data-composer-compact-label="true"
                className={`text-[10.5px] tabular-nums ${
                  report.usedPercent >= 75 ? 'text-amber-400' : 'text-foreground-muted'
                }`}
              >
                %{report.usedPercent}
              </span>
            )}
          </Button>
        }
      />
      <Popover.Content
        align="end"
        side="top"
        className="flex w-[360px] max-w-[88vw] flex-col gap-3 p-3 text-xs"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <Gauge className="size-3.5 text-sky-400" aria-hidden="true" />
            <span>Bağlam dökümü</span>
          </div>
          <span className="text-[11px] text-foreground-muted tabular-nums">
            {formatTokensShort(report.totalUsed)} / {formatTokensShort(report.contextSize)} (%
            {report.usedPercent})
          </span>
        </div>

        {/* Bölümlü doluluk çubuğu */}
        <div className="flex h-2 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
          {report.segments.map((seg) =>
            seg.percentOfWindow > 0 ? (
              <div
                key={seg.key}
                className={`${SEGMENT_COLORS[seg.key]} h-full transition-all`}
                style={{ width: `${Math.max(1, seg.percentOfWindow)}%` }}
                title={`${seg.label}: ${formatTokensShort(seg.tokens)}`}
              />
            ) : null
          )}
        </div>

        {/* Kategori satırları */}
        <div className="flex flex-col gap-1.5">
          {report.segments.map((seg) => (
            <div key={seg.key} className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={`size-2 shrink-0 rounded-full ${SEGMENT_COLORS[seg.key]}`}
                  aria-hidden="true"
                />
                <span className="truncate text-foreground">{seg.label}</span>
                {seg.detail && (
                  <span className="truncate text-[10px] text-foreground-muted">· {seg.detail}</span>
                )}
              </div>
              <span className="shrink-0 text-[11px] text-foreground-muted tabular-nums">
                {formatTokensShort(seg.tokens)} ({seg.percentOfUsed}%)
              </span>
            </div>
          ))}
          <div className="flex items-center justify-between border-t border-border/60 pt-1 text-[11px] text-foreground-muted">
            <span>Kalan boş alan</span>
            <span className="tabular-nums">{formatTokensShort(report.remainingTokens)}</span>
          </div>
        </div>

        {report.warnings.length > 0 && (
          <div className="flex flex-col gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
            {report.warnings.map((warning) => (
              <div key={warning} className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-400" aria-hidden="true" />
                <span>{warning}</span>
              </div>
            ))}
          </div>
        )}

        {/* Hedefli sıkıştırma */}
        <div className="flex flex-col gap-1.5 border-t border-border/70 pt-2">
          <div className="text-[11px] font-medium text-foreground">Hedefli sıkıştırma</div>
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              handleRunCompact();
            }}
          >
            <Input
              value={focus}
              onChange={(event) => setFocus(event.target.value)}
              placeholder="Neyi koruyarak sıkıştırayım? (isteğe bağlı)"
              className="h-7 flex-1 text-xs"
              disabled={compactDisabled}
            />
            <Button type="submit" variant="primary" size="xs" disabled={compactDisabled}>
              Sıkıştır
            </Button>
          </form>
          <div className="flex flex-wrap gap-1">
            {COMPACT_FOCUS_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={compactDisabled}
                onClick={() => handleRunCompact(preset)}
                className="cursor-pointer rounded-md border border-border/70 bg-foreground/[0.04] px-2 py-0.5 text-[10.5px] text-foreground-muted transition-colors hover:bg-foreground/[0.1] hover:text-foreground disabled:cursor-default disabled:opacity-45"
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
      </Popover.Content>
    </Popover.Root>
  );
});
