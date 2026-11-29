import { ContextMenu, toast } from '@orkestra/ui/react/primitives';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Copy,
  LayoutGrid,
  Link,
  MessageSquare,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  SearchCheck,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import React from 'react';
import { buildDeepLink } from '@core/primitives/deep-links/api/deep-link';

export interface TaskContextMenuViewSwitch {
  targetType: 'pty' | 'acp';
  label: string;
  disabled?: boolean;
  disabledReason?: string;
  onSwitch: () => void;
}

interface TaskContextMenuProps {
  children: React.ReactNode;
  isPinned: boolean;
  canPin: boolean;
  isArchived: boolean;
  archiveDisabledReason?: string;
  branchName?: string;
  /** Verilirse "Bağlantıyı kopyala" öğesi görevin `orkestra://task/<id>` bağlantısını kopyalar. */
  taskId?: string;
  /** Verilirse "Sohbet kimliğini kopyala" öğesi öncelikle bu sohbet kimliğini kopyalar. */
  chatId?: string;
  /** Varsa sağ tık menüsünde "Terminal moduna geç" / "Sohbet moduna geç" öğesini gösterir. */
  viewSwitch?: TaskContextMenuViewSwitch;
  onPin: () => void;
  onUnpin: () => void;
  onRename: () => void;
  onArchive: () => void;
  onRestore?: () => void;
  onReconnect?: () => void;
  onConvertAutomation?: () => void;
  /** Görevin değişiklikleri için kod incelemesi başlatır. */
  onReview?: () => void;
  /** Görevi Pano görünümüne ekler; verilmezse öğe gösterilmez. */
  onAddToBoard?: () => void;
  /** Görevi Panodan çıkarır; verilmezse öğe gösterilmez. */
  onRemoveFromBoard?: () => void;
  /** Elle sıralanabilen listelerde öğeyi bir adım yukarı taşır; verilmezse öğe gösterilmez. */
  onMoveUp?: () => void;
  /** Elle sıralanabilen listelerde öğeyi bir adım aşağı taşır; verilmezse öğe gösterilmez. */
  onMoveDown?: () => void;
  onSnooze?: (durationMs: number) => void;
  onCustomSnooze?: () => void;
  onDelete: () => void;
  onOpenChange?: (open: boolean) => void;
}

export function TaskContextMenu({
  children,
  isPinned,
  canPin,
  isArchived,
  archiveDisabledReason,
  branchName,
  taskId,
  chatId,
  viewSwitch,
  onPin,
  onUnpin,
  onRename,
  onArchive,
  onRestore,
  onReconnect,
  onConvertAutomation,
  onReview,
  onAddToBoard,
  onRemoveFromBoard,
  onMoveUp,
  onMoveDown,
  onSnooze,
  onCustomSnooze,
  onDelete,
  onOpenChange,
}: TaskContextMenuProps) {
  const archiveDisabledReasonId = React.useId();
  const handleCopyBranchName = async () => {
    if (!branchName) return;

    try {
      await navigator.clipboard.writeText(branchName);
      toast('Branch name copied');
    } catch {
      toast.error('Copy failed', {
        description: 'The branch name could not be copied to the clipboard.',
      });
    }
  };

  const resolvedChatId = chatId || taskId;

  const handleCopyChatId = async () => {
    if (!resolvedChatId) return;

    try {
      await navigator.clipboard.writeText(resolvedChatId);
      toast('Sohbet kimliği kopyalandı', {
        description: `${resolvedChatId.slice(0, 8)}… — başka bir sohbete yapıştırıp bu sohbete mesaj atabilirsin.`,
      });
    } catch {
      toast.error('Kopyalanamadı', {
        description: 'Sohbet kimliği panoya kopyalanamadı.',
      });
    }
  };

  const handleCopyLink = async () => {
    if (!taskId) return;

    try {
      await navigator.clipboard.writeText(buildDeepLink({ kind: 'task', id: taskId }));
      toast('Bağlantı kopyalandı');
    } catch {
      toast.error('Kopyalanamadı', {
        description: 'Bağlantı panoya kopyalanamadı.',
      });
    }
  };

  return (
    <ContextMenu.Root onOpenChange={onOpenChange}>
      <ContextMenu.Trigger>{children}</ContextMenu.Trigger>
      <ContextMenu.Content finalFocus={false}>
        {canPin &&
          (isPinned ? (
            <ContextMenu.Item onClick={onUnpin}>
              <PinOff className="size-4" />
              Unpin task
            </ContextMenu.Item>
          ) : (
            <ContextMenu.Item onClick={onPin}>
              <Pin className="size-4" />
              Pin task
            </ContextMenu.Item>
          ))}
        <ContextMenu.Item onClick={onRename}>
          <Pencil className="size-4" />
          Rename
        </ContextMenu.Item>
        {viewSwitch && (
          <ContextMenu.Item
            disabled={viewSwitch.disabled}
            title={viewSwitch.disabledReason}
            onClick={viewSwitch.onSwitch}
          >
            {viewSwitch.targetType === 'pty' ? (
              <Terminal className="size-4" />
            ) : (
              <MessageSquare className="size-4" />
            )}
            {viewSwitch.label}
          </ContextMenu.Item>
        )}
        {onMoveUp && (
          <ContextMenu.Item onClick={onMoveUp}>
            <ArrowUp className="size-4" />
            Yukarı taşı
          </ContextMenu.Item>
        )}
        {onMoveDown && (
          <ContextMenu.Item onClick={onMoveDown}>
            <ArrowDown className="size-4" />
            Aşağı taşı
          </ContextMenu.Item>
        )}
        {onReconnect && (
          <ContextMenu.Item onClick={onReconnect}>
            <RotateCcw className="size-4" />
            Reconnect
          </ContextMenu.Item>
        )}
        {onConvertAutomation && (
          <ContextMenu.Item onClick={onConvertAutomation}>
            <MessageSquare className="size-4" />
            Convert to regular task
          </ContextMenu.Item>
        )}
        {onSnooze && (
          <>
            <ContextMenu.Separator />
            <ContextMenu.Group>
              <ContextMenu.Label>Ertele</ContextMenu.Label>
              <ContextMenu.Item onClick={() => onSnooze(30 * 60_000)}>
                <CalendarClock className="size-4" />
                30 dakika
              </ContextMenu.Item>
              <ContextMenu.Item onClick={() => onSnooze(2 * 60 * 60_000)}>
                <CalendarClock className="size-4" />2 saat
              </ContextMenu.Item>
              <ContextMenu.Item onClick={() => onSnooze(24 * 60 * 60_000)}>
                <CalendarClock className="size-4" />
                24 saat
              </ContextMenu.Item>
              {onCustomSnooze && (
                <ContextMenu.Item onClick={onCustomSnooze}>
                  <CalendarClock className="size-4" />
                  Özel tarih ve saat…
                </ContextMenu.Item>
              )}
            </ContextMenu.Group>
            <ContextMenu.Separator />
          </>
        )}
        {!isArchived && (
          <ContextMenu.Item
            disabled={!!archiveDisabledReason}
            aria-describedby={archiveDisabledReason ? archiveDisabledReasonId : undefined}
            onClick={onArchive}
          >
            <Archive className="size-4" />
            Archive
          </ContextMenu.Item>
        )}
        {archiveDisabledReason && (
          <span id={archiveDisabledReasonId} className="sr-only">
            {archiveDisabledReason}
          </span>
        )}
        {isArchived && onRestore && (
          <ContextMenu.Item onClick={onRestore}>
            <RotateCcw className="size-4" />
            Restore
          </ContextMenu.Item>
        )}
        {onReview && (
          <ContextMenu.Item onClick={onReview}>
            <SearchCheck className="size-4" />
            Değişiklikleri incele…
          </ContextMenu.Item>
        )}
        {onAddToBoard && (
          <ContextMenu.Item onClick={onAddToBoard}>
            <LayoutGrid className="size-4" />
            Add to board
          </ContextMenu.Item>
        )}
        {onRemoveFromBoard && (
          <ContextMenu.Item onClick={onRemoveFromBoard}>
            <X className="size-4" />
            Remove from board
          </ContextMenu.Item>
        )}
        {branchName && (
          <ContextMenu.Item onClick={() => void handleCopyBranchName()}>
            <Copy className="size-4" />
            Copy branch name
          </ContextMenu.Item>
        )}
        {resolvedChatId && (
          <ContextMenu.Item onClick={() => void handleCopyChatId()}>
            <Copy className="size-4" />
            Sohbet kimliğini kopyala
          </ContextMenu.Item>
        )}
        {taskId && (
          <ContextMenu.Item onClick={() => void handleCopyLink()}>
            <Link className="size-4" />
            Bağlantıyı kopyala
          </ContextMenu.Item>
        )}
        <ContextMenu.Separator />
        <ContextMenu.Item variant="destructive" onClick={onDelete}>
          <Trash2 className="size-4" />
          Delete
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
}
