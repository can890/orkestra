import type { ReactNode } from 'react';
import { compactTime } from '@/core/inbox';
import type { NotificationView } from '@/core/mappers';
import { triggerHaptic } from '@/core/native-bridge';
import {
  AlertCircleIcon,
  BellIcon,
  CheckCheckIcon,
  CheckIcon,
  MessageSquareIcon,
  ShieldAlertIcon,
  XIcon,
} from './icons';
import { Button, EmptyState, IconButton, Sheet } from './kit';

type NotifKind = 'permission' | 'question' | 'done' | 'error' | 'other';

/** Masaüstü bildirim türünü (ör. `agent-attention`, `agent-complete`) görsel gruba indirger. */
function classify(kind: string): NotifKind {
  const k = kind.toLowerCase();
  if (k.includes('error') || k.includes('fail')) return 'error';
  if (k.includes('question') || k.includes('input')) return 'question';
  if (k.includes('permission') || k.includes('attention') || k.includes('approval')) {
    return 'permission';
  }
  if (k.includes('complete') || k.includes('done') || k.includes('finish')) return 'done';
  return 'other';
}

const KIND_META: Record<NotifKind, { icon: ReactNode; label: string }> = {
  permission: { icon: <ShieldAlertIcon size={19} />, label: 'Onay' },
  question: { icon: <MessageSquareIcon size={19} />, label: 'Soru' },
  done: { icon: <CheckIcon size={19} />, label: 'Bitti' },
  error: { icon: <AlertCircleIcon size={19} />, label: 'Hata' },
  other: { icon: <BellIcon size={19} />, label: 'Bildirim' },
};

export function NotificationsSheet(props: {
  open: boolean;
  hostName?: string;
  notifications: NotificationView[];
  onOpenNotification: (item: NotificationView) => void;
  onMarkAllRead: () => void;
  onDismiss: (id: string) => void;
  onClose: () => void;
}) {
  const unreadCount = props.notifications.filter((n) => n.readAt === null).length;

  return (
    <Sheet
      open={props.open}
      onClose={props.onClose}
      title="Bildirimler"
      subtitle={
        unreadCount > 0
          ? `${unreadCount} okunmamış`
          : props.notifications.length > 0
            ? 'Hepsi okundu'
            : props.hostName
      }
      className="nt-sheet"
      footer={
        unreadCount > 0 ? (
          <Button
            variant="secondary"
            block
            leading={<CheckCheckIcon size={17} />}
            onClick={() => {
              triggerHaptic('light');
              props.onMarkAllRead();
            }}
          >
            Tümünü okundu say
          </Button>
        ) : undefined
      }
    >
      {props.notifications.length === 0 ? (
        <EmptyState icon={<BellIcon size={32} />} title="Bildirim yok">
          {props.hostName || 'Bilgisayar'} üzerindeki ajanlar bir işi bitirince ya da onay
          bekleyince burada görünür.
        </EmptyState>
      ) : (
        <ul className="nt-list">
          {props.notifications.map((item) => {
            const unread = item.readAt === null;
            const kind = classify(item.kind);
            const meta = KIND_META[kind];
            return (
              <li key={item.id} className={`nt-item is-${kind}${unread ? ' is-unread' : ''}`}>
                <button
                  type="button"
                  className="nt-main"
                  aria-label={`${meta.label}: ${item.title}${unread ? ', okunmadı' : ''}`}
                  onClick={() => {
                    triggerHaptic('light');
                    props.onOpenNotification(item);
                  }}
                >
                  <span className="nt-icon" aria-hidden="true">
                    {meta.icon}
                  </span>
                  <span className="nt-text">
                    <span className="nt-title-line">
                      <span className="nt-title">{item.title}</span>
                      {item.count > 1 ? <span className="nt-count">×{item.count}</span> : null}
                    </span>
                    {item.body ? <span className="nt-body">{item.body}</span> : null}
                    <span className="nt-meta">
                      {unread ? <span className="sv-status-dot is-unread" /> : null}
                      <span>{meta.label}</span>
                      {item.createdAt > 0 ? (
                        <>
                          <span className="nt-sep">·</span>
                          <span>{compactTime(item.createdAt)}</span>
                        </>
                      ) : null}
                    </span>
                  </span>
                </button>
                <IconButton
                  label="Bildirimi kaldır"
                  className="nt-dismiss"
                  onClick={() => props.onDismiss(item.id)}
                >
                  <XIcon size={16} />
                </IconButton>
              </li>
            );
          })}
        </ul>
      )}
    </Sheet>
  );
}
